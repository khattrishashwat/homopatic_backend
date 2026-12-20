const SiteSettings = require('../models/SiteSettings');
const WhatsAppLog = require('../models/WhatsAppLog');
const WhatsAppConsent = require('../models/WhatsAppConsent');
const Patient = require('../models/Patient');
const { normalizeWhatsAppPhone } = require('../utils/phoneNormalizer');
const { getGraphApiVersion, resolveTemplate } = require('./whatsappTemplates');

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_RETRIES = 3;
const RETRY_DELAYS_MS = [2 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000];
const RETRY_CLAIM_STALE_MS = 10 * 60 * 1000;
const SCHEDULER_MANAGED_EVENTS = new Set(['appointment_reminder_24h', 'order_payment_pending']);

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
 * Syncs WhatsApp opt-in/opt-out fields onto matching Patient records using normalized E.164 comparison.
 * Never modifies Patient.phone and never creates WhatsAppConsent records from Patient alone.
 */
async function syncPatientConsentByPhone(normalizedPhone, updateFields) {
  if (!normalizedPhone || !updateFields || typeof updateFields !== 'object') {
    return { matchedCount: 0, modifiedCount: 0 };
  }

  const tailDigits = String(normalizedPhone).replace(/\D/g, '').slice(-8);
  if (tailDigits.length < 6) {
    return { matchedCount: 0, modifiedCount: 0 };
  }

  const escapedPattern = tailDigits.split('').join('[^\\d]*');
  const candidateRegex = new RegExp(`${escapedPattern}$`);

  const candidates = await Patient.find({
    phone: { $regex: candidateRegex },
  })
    .select('_id phone')
    .lean();

  const matchingIds = candidates
    .filter((p) => {
      const check = normalizeWhatsAppPhone(p.phone);
      return check.valid && check.normalized === normalizedPhone;
    })
    .map((p) => p._id);

  if (matchingIds.length === 0) {
    return { matchedCount: 0, modifiedCount: 0 };
  }

  return Patient.updateMany(
    { _id: { $in: matchingIds } },
    { $set: updateFields }
  );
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

  await syncPatientConsentByPhone(phoneCheck.normalized, {
    whatsappOptIn: true,
    whatsappOptOut: false,
    whatsappOptInAt: now,
  }).catch(() => {});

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

function computeRetryUpdate(currentRetryCount, maxRetries, isRetryAttempt, enableRetrySchedule, nowMs = Date.now()) {
  if (!enableRetrySchedule) {
    return {
      retryCount: currentRetryCount,
      retryStatus: 'none',
      nextRetryAt: null,
      retryClaimedAt: null,
    };
  }

  const nextCount = isRetryAttempt ? currentRetryCount + 1 : currentRetryCount;
  if (nextCount >= maxRetries) {
    return {
      retryCount: nextCount,
      retryStatus: 'exhausted',
      nextRetryAt: null,
      retryClaimedAt: null,
    };
  }

  const delayMs = RETRY_DELAYS_MS[Math.min(nextCount, RETRY_DELAYS_MS.length - 1)];
  return {
    retryCount: nextCount,
    retryStatus: 'scheduled',
    nextRetryAt: new Date(nowMs + delayMs),
    retryClaimedAt: null,
  };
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
  enableRetrySchedule = !SCHEDULER_MANAGED_EVENTS.has(eventType),
  existingLogId = undefined,
  isRetry = false,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  let logDoc = null;

  try {
    const config = getWhatsAppConfig();
    if (!config.enabledByEnv) {
      console.warn(`[WhatsAppService] Skipped [${eventType}]: whatsapp_disabled_by_env`);
      return {
        success: false,
        sent: false,
        skipped: true,
        releaseClaim: true,
        reason: 'whatsapp_disabled_by_env',
      };
    }

    const siteEnabled = await isSiteWhatsAppEnabled();
    if (!siteEnabled) {
      console.warn(`[WhatsAppService] Skipped [${eventType}]: whatsapp_disabled_in_settings`);
      return {
        success: false,
        sent: false,
        skipped: true,
        releaseClaim: true,
        reason: 'whatsapp_disabled_in_settings',
      };
    }

    const eligibility = await checkWhatsAppEligibility({ rawPhone: to, explicitOptIn });
    if (!eligibility.eligible) {
      console.warn(`[WhatsAppService] Skipped [${eventType}] for ${to || 'unknown'}: ${eligibility.reason}`);
      return {
        success: false,
        sent: false,
        skipped: true,
        releaseClaim: false,
        reason: eligibility.reason,
        to: eligibility.normalizedPhone,
      };
    }

    let template;
    try {
      template = resolveTemplate(eventType, context);
    } catch (tplErr) {
      return {
        success: false,
        sent: false,
        skipped: true,
        releaseClaim: false,
        reason: tplErr.code || 'invalid_template_config',
        errorMessage: sanitizeErrorMessage(tplErr.message),
        to: eligibility.normalizedPhone,
      };
    }

    if (!config.hasValidCredentials) {
      return {
        success: false,
        sent: false,
        skipped: true,
        releaseClaim: true,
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
        releaseClaim: true,
        reason: 'fetch_unavailable',
        to: eligibility.normalizedPhone,
        templateName: template.templateName,
      };
    }

    const safeContextData =
      eventType === 'contact_acknowledgement'
        ? { name: context?.name }
        : eventType === 'patient_registered'
        ? { name: context?.patient?.name, patientId: context?.patient?.patientId }
        : undefined;

    if (existingLogId) {
      logDoc = await WhatsAppLog.findById(existingLogId);
    }

    if (logDoc) {
      logDoc.templateName = template.templateName;
      logDoc.payload = {
        languageCode: template.languageCode,
        parameters: template.bodyParameters,
      };
    } else {
      logDoc = await WhatsAppLog.create({
        recipientPhone: eligibility.normalizedPhone,
        templateName: template.templateName,
        eventType,
        appointment: appointmentId || undefined,
        order: orderId || undefined,
        status: 'pending',
        maxRetries: DEFAULT_MAX_RETRIES,
        retryStatus: 'none',
        contextData: safeContextData,
        payload: {
          languageCode: template.languageCode,
          parameters: template.bodyParameters,
        },
      });
    }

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
      const metaStatus = resData.messages[0].message_status || 'accepted';
      logDoc.status = 'sent';
      logDoc.metaStatus = metaStatus;
      logDoc.metaMessageId = metaMessageId;
      logDoc.transientFailure = false;
      logDoc.retryStatus = isRetry ? 'completed' : 'none';
      logDoc.nextRetryAt = null;
      logDoc.retryClaimedAt = null;
      logDoc.errorCode = undefined;
      logDoc.errorMessage = undefined;
      logDoc.sentAt = new Date();
      if (isRetry) {
        logDoc.retryCount = (logDoc.retryCount || 0) + 1;
      }
      await logDoc.save();

      return {
        success: true,
        sent: true,
        accepted: true,
        metaStatus,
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
    const isTransient = response.status >= 500 || response.status === 429;

    logDoc.status = 'failed';
    logDoc.metaStatus = 'failed';
    logDoc.transientFailure = isTransient;
    logDoc.errorCode = errCode;
    logDoc.errorMessage = safeMsg;
    logDoc.failedAt = new Date();

    if (isTransient) {
      const retryState = computeRetryUpdate(
        logDoc.retryCount || 0,
        logDoc.maxRetries || DEFAULT_MAX_RETRIES,
        isRetry,
        enableRetrySchedule
      );
      Object.assign(logDoc, retryState);
    } else {
      logDoc.retryStatus = isRetry ? 'exhausted' : 'none';
      logDoc.nextRetryAt = null;
      logDoc.retryClaimedAt = null;
    }

    await logDoc.save();
    console.error(`[WhatsAppService] Meta API Rejected [${eventType}] (${errCode}): ${safeMsg}`);

    return {
      success: false,
      sent: false,
      permanentFailure: !isTransient,
      transientFailure: isTransient,
      to: eligibility.normalizedPhone,
      templateName: template.templateName,
      errorCode: errCode,
      errorMessage: safeMsg,
      retryStatus: logDoc.retryStatus,
      nextRetryAt: logDoc.nextRetryAt,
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
      logDoc.metaStatus = 'failed';
      logDoc.transientFailure = true;
      logDoc.errorCode = isAbort ? 'TIMEOUT' : 'NETWORK_ERROR';
      logDoc.errorMessage = safeMsg;
      logDoc.failedAt = new Date();
      const retryState = computeRetryUpdate(
        logDoc.retryCount || 0,
        logDoc.maxRetries || DEFAULT_MAX_RETRIES,
        isRetry,
        enableRetrySchedule
      );
      Object.assign(logDoc, retryState);
      await logDoc.save().catch(() => {});
    }

    console.error(`[WhatsAppService] Failed [${eventType}]:`, safeMsg);
    return {
      success: false,
      sent: false,
      transientFailure: true,
      errorCode: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
      errorMessage: safeMsg,
      retryStatus: logDoc?.retryStatus,
      nextRetryAt: logDoc?.nextRetryAt,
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

// 10. New Patient Registration – Clinic Patient ID (MD'sH/...)
exports.sendPatientRegistrationId = async (patient, options = {}) => {
  const { explicitOptIn, ...restOptions } = options;
  return sendTemplateMessage({
    to: patient?.phone,
    eventType: 'patient_registered',
    context: { patient },
    explicitOptIn: Boolean(explicitOptIn ?? patient?.whatsappOptIn),
    ...restOptions,
  });
};

// 11. Product Order – Dispatched with Courier & Tracking
exports.sendOrderDispatched = async (order, options = {}) => {
  return sendTemplateMessage({
    to: order?.customer_phone,
    eventType: 'order_dispatched',
    context: { order },
    orderId: order?._id,
    explicitOptIn: Boolean(order?.whatsappOptIn),
    ...options,
  });
};

// 12. Product Order – Delivered Confirmation
exports.sendOrderDelivered = async (order, options = {}) => {
  return sendTemplateMessage({
    to: order?.customer_phone,
    eventType: 'order_delivered',
    context: { order },
    orderId: order?._id,
    explicitOptIn: Boolean(order?.whatsappOptIn),
    ...options,
  });
};

// 13. Appointment – Rescheduled Slot Notification
exports.sendAppointmentRescheduled = async (appointment, slot, options = {}) => {
  return sendTemplateMessage({
    to: resolveAppointmentRecipient(appointment),
    eventType: 'appointment_rescheduled',
    context: { appointment, slot },
    appointmentId: appointment?._id,
    explicitOptIn: resolveAppointmentOptIn(appointment),
    ...options,
  });
};

// 14. Appointment – Consultation Mode Updated
exports.sendAppointmentConsultationModeChanged = async (appointment, slot, consultationType, options = {}) => {
  return sendTemplateMessage({
    to: resolveAppointmentRecipient(appointment),
    eventType: 'appointment_consultation_mode_changed',
    context: { appointment, slot, consultationType },
    appointmentId: appointment?._id,
    explicitOptIn: resolveAppointmentOptIn(appointment),
    ...options,
  });
};

// 15. Appointment – Completed / Follow-Up
exports.sendAppointmentCompleted = async (appointment, slot, options = {}) => {
  return sendTemplateMessage({
    to: resolveAppointmentRecipient(appointment),
    eventType: 'appointment_completed',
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

async function resolveRetryContext(log) {
  const Appointment = require('../models/Appointment');
  const Order = require('../models/Order');

  if (log.eventType === 'contact_acknowledgement') {
    return {
      valid: true,
      to: log.recipientPhone,
      context: { name: log.contextData?.name || log.payload?.parameters?.[0] || 'Visitor' },
      explicitOptIn: false,
    };
  }

  if (log.eventType === 'patient_registered') {
    return {
      valid: true,
      to: log.recipientPhone,
      context: {
        patient: {
          name: log.contextData?.name || log.payload?.parameters?.[0] || 'Patient',
          patientId: log.contextData?.patientId || log.payload?.parameters?.[1] || "MD'sH",
          phone: log.recipientPhone,
        },
      },
      explicitOptIn: false,
    };
  }

  if (log.eventType.startsWith('appointment_')) {
    if (!log.appointment) {
      return { valid: false, reason: 'missing_appointment_reference' };
    }
    const appointment = await Appointment.findById(log.appointment).populate('slot patient');
    if (!appointment) {
      return { valid: false, reason: 'appointment_deleted' };
    }

    if (
      log.eventType === 'appointment_confirmed' ||
      log.eventType === 'appointment_reminder_24h' ||
      log.eventType === 'appointment_rescheduled'
    ) {
      if (['cancelled', 'rejected', 'completed', 'missed'].includes(appointment.status)) {
        return { valid: false, reason: `appointment_${appointment.status}` };
      }
      if (appointment.paymentMethod === 'online' && appointment.payment_status !== 'paid') {
        return { valid: false, reason: `appointment_payment_${appointment.payment_status}` };
      }
      const slotStart = appointment.slot?.startTime || appointment.appointmentDate;
      if (slotStart && new Date(slotStart).getTime() <= Date.now()) {
        return { valid: false, reason: 'appointment_already_past' };
      }
    } else if (log.eventType === 'appointment_consultation_mode_changed') {
      if (['cancelled', 'rejected', 'completed', 'missed'].includes(appointment.status)) {
        return { valid: false, reason: `appointment_${appointment.status}` };
      }
    } else if (
      log.eventType === 'appointment_cancelled_paid' ||
      log.eventType === 'appointment_cancelled_unpaid'
    ) {
      if (appointment.status !== 'cancelled') {
        return { valid: false, reason: `appointment_status_${appointment.status}` };
      }
    } else if (log.eventType === 'appointment_missed') {
      if (appointment.status !== 'missed') {
        return { valid: false, reason: `appointment_status_${appointment.status}` };
      }
    } else if (log.eventType === 'appointment_completed') {
      if (appointment.status !== 'completed') {
        return { valid: false, reason: `appointment_status_${appointment.status}` };
      }
    }

    return {
      valid: true,
      to: resolveAppointmentRecipient(appointment) || log.recipientPhone,
      context: { appointment, slot: appointment.slot },
      explicitOptIn: resolveAppointmentOptIn(appointment),
    };
  }

  if (log.eventType.startsWith('order_')) {
    if (!log.order) {
      return { valid: false, reason: 'missing_order_reference' };
    }
    const order = await Order.findById(log.order);
    if (!order) {
      return { valid: false, reason: 'order_deleted' };
    }
    if (['cancelled', 'refunded'].includes(order.order_status) || order.payment_status === 'refunded') {
      return { valid: false, reason: `order_${order.order_status}` };
    }
    if (log.eventType === 'order_payment_completed' && order.payment_status !== 'completed') {
      return { valid: false, reason: `order_payment_${order.payment_status}` };
    }
    if (
      log.eventType === 'order_dispatched' &&
      !['shipped', 'dispatched', 'delivered'].includes(order.order_status)
    ) {
      return { valid: false, reason: `order_status_${order.order_status}` };
    }
    if (log.eventType === 'order_delivered' && order.order_status !== 'delivered') {
      return { valid: false, reason: `order_status_${order.order_status}` };
    }

    return {
      valid: true,
      to: order.customer_phone || log.recipientPhone,
      context: { order },
      explicitOptIn: Boolean(order.whatsappOptIn),
    };
  }

  return { valid: false, reason: 'unsupported_retry_event' };
}

/**
 * Processes scheduled transient-failure retries persisted in WhatsAppLog.
 * Safe across PM2 restarts and concurrent workers via atomic retryClaimedAt locking.
 */
async function processPendingRetries(options = {}) {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const limit = Number(options.limit) || 15;
  const now = new Date(nowMs);
  const staleCutoff = new Date(nowMs - RETRY_CLAIM_STALE_MS);

  const config = getWhatsAppConfig();
  if (!config.enabledByEnv || !config.hasValidCredentials) {
    return { checked: 0, retried: 0, sent: 0, superseded: 0, skipped: 'whatsapp_disabled_or_unconfigured' };
  }

  const siteEnabled = await isSiteWhatsAppEnabled();
  if (!siteEnabled) {
    return { checked: 0, retried: 0, sent: 0, superseded: 0, skipped: 'whatsapp_disabled_in_settings' };
  }

  let checked = 0;
  let retried = 0;
  let sent = 0;
  let superseded = 0;

  for (let i = 0; i < limit; i++) {
    const claimed = await WhatsAppLog.findOneAndUpdate(
      {
        status: 'failed',
        transientFailure: true,
        retryStatus: 'scheduled',
        nextRetryAt: { $lte: now },
        $or: [{ retryClaimedAt: null }, { retryClaimedAt: { $lte: staleCutoff } }],
      },
      { $set: { retryClaimedAt: now } },
      { sort: { nextRetryAt: 1 }, new: true }
    );

    if (!claimed) break;
    checked++;

    const maxRetries = claimed.maxRetries || DEFAULT_MAX_RETRIES;
    if ((claimed.retryCount || 0) >= maxRetries) {
      await WhatsAppLog.findByIdAndUpdate(claimed._id, {
        $set: { retryStatus: 'exhausted', nextRetryAt: null, retryClaimedAt: null },
      }).catch(() => {});
      continue;
    }

    try {
      const resolved = await resolveRetryContext(claimed);
      if (!resolved.valid) {
        await WhatsAppLog.findByIdAndUpdate(claimed._id, {
          $set: {
            retryStatus: 'superseded',
            nextRetryAt: null,
            retryClaimedAt: null,
            errorMessage: `Retry cancelled: ${resolved.reason}`,
          },
        }).catch(() => {});
        superseded++;
        continue;
      }

      const eligibility = await checkWhatsAppEligibility({
        rawPhone: resolved.to,
        explicitOptIn: resolved.explicitOptIn,
      });

      if (!eligibility.eligible) {
        await WhatsAppLog.findByIdAndUpdate(claimed._id, {
          $set: {
            retryStatus: 'superseded',
            nextRetryAt: null,
            retryClaimedAt: null,
            errorMessage: `Retry cancelled: ${eligibility.reason}`,
          },
        }).catch(() => {});
        superseded++;
        continue;
      }

      retried++;
      const res = await sendTemplateMessage({
        to: resolved.to,
        eventType: claimed.eventType,
        context: resolved.context,
        appointmentId: claimed.appointment,
        orderId: claimed.order,
        explicitOptIn: resolved.explicitOptIn,
        enableRetrySchedule: true,
        existingLogId: claimed._id,
        isRetry: true,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
      });

      if (res?.sent) {
        sent++;
      } else if (res?.releaseClaim) {
        await WhatsAppLog.findByIdAndUpdate(claimed._id, {
          $set: { retryClaimedAt: null },
        }).catch(() => {});
      }
    } catch (err) {
      await WhatsAppLog.findByIdAndUpdate(claimed._id, {
        $set: { retryClaimedAt: null },
      }).catch(() => {});
      console.error(`[WhatsAppRetry] Error processing retry ${claimed._id}:`, err.message);
    }
  }

  return { checked, retried, sent, superseded };
}

exports.sendTemplateMessage = sendTemplateMessage;
exports.recordWhatsAppConsent = recordWhatsAppConsent;
exports.syncPatientConsentByPhone = syncPatientConsentByPhone;
exports.checkWhatsAppEligibility = checkWhatsAppEligibility;
exports.getWhatsAppConfig = getWhatsAppConfig;
exports.processPendingRetries = processPendingRetries;
