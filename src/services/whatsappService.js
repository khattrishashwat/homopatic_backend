const SiteSettings = require('../models/SiteSettings');
const WhatsAppLog = require('../models/WhatsAppLog');
const WhatsAppConsent = require('../models/WhatsAppConsent');
const Patient = require('../models/Patient');
const { normalizeWhatsAppPhone } = require('../utils/phoneNormalizer');
const { getGraphApiVersion, resolveTemplate } = require('./whatsappTemplates');

const DEFAULT_TIMEOUT_MS = 10000;

function isPlaceholderCredential(val) {
  if (!val || typeof val !== 'string') return true;
  const trimmed = val.trim();
  return !trimmed || trimmed.includes('your_') || trimmed.includes('placeholder');
}

function getWhatsAppConfig() {
  const enabledEnv = String(process.env.WHATSAPP_ENABLED || '').trim().toLowerCase();
  const enabledByEnv = enabledEnv === 'true' || enabledEnv === '1';
  const phoneNumberId = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const graphVersion = getGraphApiVersion();

  const hasValidCredentials =
    !isPlaceholderCredential(phoneNumberId) && !isPlaceholderCredential(accessToken);

  return {
    enabledByEnv,
    phoneNumberId,
    accessToken,
    graphVersion,
    hasValidCredentials,
  };
}

function sanitizeErrorMessage(message, secrets = []) {
  let safe = String(message || 'Unknown WhatsApp API error');
  for (const secret of secrets) {
    if (secret && typeof secret === 'string' && secret.length > 4) {
      safe = safe.split(secret).join('******');
    }
  }
  return safe.slice(0, 400);
}

/**
 * Records explicit customer WhatsApp opt-in when checked on booking, contact, or checkout forms.
 * Does not override an existing opt-in with false when a separate form does not request WhatsApp.
 */
async function recordWhatsAppConsent({ phone, optIn, source = 'unknown' }) {
  const phoneCheck = normalizeWhatsAppPhone(phone);
  if (!phoneCheck.valid || optIn !== true) {
    return null;
  }

  const now = new Date();
  const consent = await WhatsAppConsent.findOneAndUpdate(
    { phone: phoneCheck.normalized },
    {
      $set: {
        phone: phoneCheck.normalized,
        optedIn: true,
        optedOut: false,
        source,
        optedInAt: now,
        lastUpdatedAt: now,
      },
      $unset: { optOutReason: 1 },
    },
    { upsert: true, new: true }
  );

  await Patient.updateMany(
    { phone: { $in: [phoneCheck.normalized, phoneCheck.normalized.slice(-10), `+${phoneCheck.normalized}`] } },
    { $set: { whatsappOptIn: true, whatsappOptOut: false, whatsappOptInAt: now } }
  ).catch(() => {});

  return consent;
}

/**
 * Checks phone validity, explicit opt-in consent, and opt-out suppression.
 */
async function checkWhatsAppEligibility({ rawPhone, explicitOptIn = false }) {
  const phoneCheck = normalizeWhatsAppPhone(rawPhone);
  if (!phoneCheck.valid) {
    return { eligible: false, reason: phoneCheck.reason, normalizedPhone: null };
  }

  const consent = await WhatsAppConsent.findOne({ phone: phoneCheck.normalized }).lean();
  if (consent?.optedOut) {
    return { eligible: false, reason: 'opted_out', normalizedPhone: phoneCheck.normalized };
  }

  const hasConsent = explicitOptIn === true || consent?.optedIn === true;
  if (!hasConsent) {
    return { eligible: false, reason: 'no_whatsapp_consent', normalizedPhone: phoneCheck.normalized };
  }

  return { eligible: true, normalizedPhone: phoneCheck.normalized };
}

async function isSiteWhatsAppEnabled() {
  try {
    const settings = await SiteSettings.findOne().select('notification_settings').lean();
    if (settings && settings.notification_settings && settings.notification_settings.enable_whatsapp === false) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

/**
 * Sends a Meta WhatsApp Cloud API approved template message.
 * Never fakes success on missing credentials, never exposes secrets, and logs attempts in WhatsAppLog.
 */
async function sendTemplateMessage({
  to,
  eventType,
  context = {},
  appointmentId = undefined,
  orderId = undefined,
  explicitOptIn = false,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  let logDoc = null;

  try {
    const config = getWhatsAppConfig();
    if (!config.enabledByEnv) {
      return { success: false, sent: false, skipped: true, reason: 'whatsapp_disabled_by_env' };
    }

    const siteEnabled = await isSiteWhatsAppEnabled();
    if (!siteEnabled) {
      return { success: false, sent: false, skipped: true, reason: 'whatsapp_disabled_in_settings' };
    }

    const eligibility = await checkWhatsAppEligibility({ rawPhone: to, explicitOptIn });
    if (!eligibility.eligible) {
      return {
        success: false,
        sent: false,
        skipped: true,
        reason: eligibility.reason,
        to: eligibility.normalizedPhone,
      };
    }

    const template = resolveTemplate(eventType, context);

    if (!config.hasValidCredentials) {
      return {
        success: false,
        sent: false,
        skipped: false,
        reason: 'missing_credentials',
        to: eligibility.normalizedPhone,
        templateName: template.templateName,
      };
    }

    if (typeof fetchImpl !== 'function') {
      return {
        success: false,
        sent: false,
        skipped: false,
        reason: 'fetch_unavailable',
        to: eligibility.normalizedPhone,
        templateName: template.templateName,
      };
    }

    logDoc = await WhatsAppLog.create({
      recipientPhone: eligibility.normalizedPhone,
      templateName: template.templateName,
      eventType,
      appointment: appointmentId || undefined,
      order: orderId || undefined,
      status: 'pending',
      payload: {
        languageCode: template.languageCode,
        parameters: template.bodyParameters,
      },
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response;
    let resData = {};
    try {
      const endpoint = `https://graph.facebook.com/${config.graphVersion}/${config.phoneNumberId}/messages`;
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: eligibility.normalizedPhone,
          type: 'template',
          template: {
            name: template.templateName,
            language: { code: template.languageCode },
            components: template.components,
          },
        }),
        signal: controller.signal,
      });

      resData = await response.json().catch(() => ({}));
    } finally {
      clearTimeout(timer);
    }

    if (response.ok && resData?.messages?.[0]?.id) {
      const metaMessageId = resData.messages[0].id;
      logDoc.status = 'sent';
      logDoc.metaMessageId = metaMessageId;
      logDoc.sentAt = new Date();
      await logDoc.save();

      return {
        success: true,
        sent: true,
        to: eligibility.normalizedPhone,
        templateName: template.templateName,
        metaMessageId,
        logId: logDoc._id,
      };
    }

    const errCode = resData?.error?.code !== undefined ? String(resData.error.code) : String(response.status || 'API_ERROR');
    const safeMsg = sanitizeErrorMessage(
      resData?.error?.message || `Meta API HTTP ${response.status}`,
      [config.accessToken, process.env.META_APP_SECRET]
    );

    logDoc.status = 'failed';
    logDoc.errorCode = errCode;
    logDoc.errorMessage = safeMsg;
    logDoc.failedAt = new Date();
    await logDoc.save();

    const isTransient = response.status >= 500 || response.status === 429;
    return {
      success: false,
      sent: false,
      transientFailure: isTransient,
      to: eligibility.normalizedPhone,
      templateName: template.templateName,
      errorCode: errCode,
      errorMessage: safeMsg,
      logId: logDoc._id,
    };
  } catch (error) {
    const isAbort = error?.name === 'AbortError';
    const safeMsg = sanitizeErrorMessage(
      isAbort ? `Request timed out after ${timeoutMs}ms` : error?.message,
      [process.env.WHATSAPP_ACCESS_TOKEN, process.env.META_APP_SECRET]
    );

    if (logDoc) {
      logDoc.status = 'failed';
      logDoc.errorCode = isAbort ? 'TIMEOUT' : 'NETWORK_ERROR';
      logDoc.errorMessage = safeMsg;
      logDoc.failedAt = new Date();
      await logDoc.save().catch(() => {});
    }

    console.error(`[WhatsAppService] Failed [${eventType}]:`, safeMsg);
    return {
      success: false,
      sent: false,
      transientFailure: true,
      errorCode: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
      errorMessage: safeMsg,
      logId: logDoc?._id,
    };
  }
}

function resolveAppointmentRecipient(appointment) {
  return appointment?.patientPhone || appointment?.patient?.phone || '';
}

function resolveAppointmentOptIn(appointment) {
  return Boolean(appointment?.whatsappOptIn || appointment?.patient?.whatsappOptIn);
}

// 1. Appointment – Patient
exports.sendAppointmentConfirmation = async (appointment, slot, options = {}) => {
  return sendTemplateMessage({
    to: resolveAppointmentRecipient(appointment),
    eventType: 'appointment_confirmed',
    context: { appointment, slot },
    appointmentId: appointment?._id,
    explicitOptIn: resolveAppointmentOptIn(appointment),
    ...options,
  });
};

// 2. Contact Form – User
exports.sendContactAcknowledgement = async ({ name, phone, whatsappOptIn = false }, options = {}) => {
  return sendTemplateMessage({
    to: phone,
    eventType: 'contact_acknowledgement',
    context: { name },
    explicitOptIn: Boolean(whatsappOptIn),
    ...options,
  });
};

// 3 & 8. Product Order – Customer / Payment Completed (consolidated single confirmation)
exports.sendOrderPaymentCompleted = async (order, options = {}) => {
  return sendTemplateMessage({
    to: order?.customer_phone,
    eventType: 'order_payment_completed',
    context: { order },
    orderId: order?._id,
    explicitOptIn: Boolean(order?.whatsappOptIn),
    ...options,
  });
};

// 4. Appointment Cancellation – Paid
exports.sendAppointmentCancelledPaid = async (appointment, slot, options = {}) => {
  return sendTemplateMessage({
    to: resolveAppointmentRecipient(appointment),
    eventType: 'appointment_cancelled_paid',
    context: { appointment, slot },
    appointmentId: appointment?._id,
    explicitOptIn: resolveAppointmentOptIn(appointment),
    ...options,
  });
};

// 5. Appointment Cancellation – Unpaid
exports.sendAppointmentCancelledUnpaid = async (appointment, slot, options = {}) => {
  return sendTemplateMessage({
    to: resolveAppointmentRecipient(appointment),
    eventType: 'appointment_cancelled_unpaid',
    context: { appointment, slot },
    appointmentId: appointment?._id,
    explicitOptIn: resolveAppointmentOptIn(appointment),
    ...options,
  });
};

// 6. Missed Appointment – Patient
exports.sendAppointmentMissed = async (appointment, slot, options = {}) => {
  return sendTemplateMessage({
    to: resolveAppointmentRecipient(appointment),
    eventType: 'appointment_missed',
    context: { appointment, slot },
    appointmentId: appointment?._id,
    explicitOptIn: resolveAppointmentOptIn(appointment),
    ...options,
  });
};

// 7. Product Order – Payment Pending
exports.sendOrderPaymentPending = async (order, options = {}) => {
  return sendTemplateMessage({
    to: order?.customer_phone,
    eventType: 'order_payment_pending',
    context: { order },
    orderId: order?._id,
    explicitOptIn: Boolean(order?.whatsappOptIn),
    ...options,
  });
};

// 9. Appointment Reminder – 24 Hours Before
exports.sendAppointmentReminder24h = async (appointment, slot, options = {}) => {
  return sendTemplateMessage({
    to: resolveAppointmentRecipient(appointment),
    eventType: 'appointment_reminder_24h',
    context: { appointment, slot },
    appointmentId: appointment?._id,
    explicitOptIn: resolveAppointmentOptIn(appointment),
    ...options,
  });
};

// Deprecated legacy helper preserved safely so existing callers do not crash; never fakes success or sends free-form text
exports.sendWhatsAppMessage = async () => {
  return {
    success: false,
    sent: false,
    skipped: true,
    reason: 'freeform_text_disabled_use_approved_template',
  };
};

exports.sendTemplateMessage = sendTemplateMessage;
exports.recordWhatsAppConsent = recordWhatsAppConsent;
exports.checkWhatsAppEligibility = checkWhatsAppEligibility;
exports.getWhatsAppConfig = getWhatsAppConfig;
