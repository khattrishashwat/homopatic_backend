const crypto = require('crypto');
const WhatsAppLog = require('../../models/WhatsAppLog');
const WhatsAppConsent = require('../../models/WhatsAppConsent');
const WebhookEvent = require('../../models/WebhookEvent');
const Patient = require('../../models/Patient');
const { normalizeWhatsAppPhone } = require('../../utils/phoneNormalizer');

const OPT_OUT_KEYWORDS = new Set(['STOP', 'UNSUBSCRIBE', 'OPTOUT', 'OPT OUT', 'CANCEL WHATSAPP', 'NO WHATSAPP']);
const OPT_IN_KEYWORDS = new Set(['START', 'UNSTOP', 'SUBSCRIBE']);

function safeCompareStrings(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyMetaSignature(rawBody, signatureHeader, appSecret = process.env.META_APP_SECRET) {
  const secret = (appSecret || '').trim();
  if (!secret || !rawBody || !signatureHeader) {
    return false;
  }

  const sigStr = String(signatureHeader).trim();
  if (!sigStr.startsWith('sha256=')) {
    return false;
  }

  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  return safeCompareStrings(expected, sigStr);
}

/**
 * GET /api/web/whatsapp/webhook
 * Meta Cloud API webhook verification challenge handler.
 */
exports.verifyWebhook = (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const expectedToken = (process.env.WHATSAPP_VERIFY_TOKEN || '').trim();
  if (!expectedToken) {
    return res.sendStatus(403);
  }

  if (mode === 'subscribe' && safeCompareStrings(token, expectedToken)) {
    return res.status(200).type('text/plain').send(String(challenge ?? ''));
  }

  return res.sendStatus(403);
};

async function handleStatusUpdate(statusItem) {
  const metaMessageId = statusItem?.id;
  const status = statusItem?.status;
  if (!metaMessageId || !status) return;

  const eventId = `wa_status_${metaMessageId}_${status}_${statusItem.timestamp || ''}`;
  const existing = await WebhookEvent.findOne({ event_id: eventId }).lean();
  if (existing && existing.status === 'processed') {
    return;
  }

  const allowedStatuses = ['sent', 'delivered', 'read', 'failed'];
  if (allowedStatuses.includes(status)) {
    const tsDate = statusItem.timestamp ? new Date(Number(statusItem.timestamp) * 1000) : new Date();
    const validDate = Number.isNaN(tsDate.getTime()) ? new Date() : tsDate;

    const update = { status };
    if (status === 'sent') update.sentAt = validDate;
    if (status === 'delivered') update.deliveredAt = validDate;
    if (status === 'read') update.readAt = validDate;
    if (status === 'failed') {
      update.failedAt = validDate;
      const errObj = Array.isArray(statusItem.errors) ? statusItem.errors[0] : null;
      if (errObj?.code !== undefined) update.errorCode = String(errObj.code);
      if (errObj?.title || errObj?.message) {
        update.errorMessage = String(errObj.title || errObj.message).slice(0, 300);
      }
    }

    await WhatsAppLog.findOneAndUpdate({ metaMessageId }, { $set: update });
  }

  await WebhookEvent.findOneAndUpdate(
    { event_id: eventId },
    {
      $set: {
        event_id: eventId,
        event_type: `whatsapp.status.${status}`,
        entity_id: metaMessageId,
        status: 'processed',
      },
    },
    { upsert: true }
  );
}

async function handleIncomingMessage(messageItem) {
  const messageId = messageItem?.id;
  if (!messageId) return;

  const eventId = `wa_msg_${messageId}`;
  const existing = await WebhookEvent.findOne({ event_id: eventId }).lean();
  if (existing && existing.status === 'processed') {
    return;
  }

  const phoneCheck = normalizeWhatsAppPhone(messageItem.from);
  const textBody = messageItem?.type === 'text' ? String(messageItem?.text?.body || '').trim().toUpperCase() : '';

  if (phoneCheck.valid && textBody) {
    if (OPT_OUT_KEYWORDS.has(textBody)) {
      const now = new Date();
      await WhatsAppConsent.findOneAndUpdate(
        { phone: phoneCheck.normalized },
        {
          $set: {
            phone: phoneCheck.normalized,
            optedIn: false,
            optedOut: true,
            source: 'webhook_reply',
            optedOutAt: now,
            optOutReason: 'STOP_KEYWORD',
            lastUpdatedAt: now,
          },
        },
        { upsert: true }
      );
      await Patient.updateMany(
        { phone: { $in: [phoneCheck.normalized, phoneCheck.normalized.slice(-10), `+${phoneCheck.normalized}`] } },
        { $set: { whatsappOptIn: false, whatsappOptOut: true, whatsappOptOutAt: now } }
      );
    } else if (OPT_IN_KEYWORDS.has(textBody)) {
      const now = new Date();
      await WhatsAppConsent.findOneAndUpdate(
        { phone: phoneCheck.normalized },
        {
          $set: {
            phone: phoneCheck.normalized,
            optedIn: true,
            optedOut: false,
            source: 'webhook_reply',
            optedInAt: now,
            lastUpdatedAt: now,
          },
          $unset: { optOutReason: 1 },
        },
        { upsert: true }
      );
      await Patient.updateMany(
        { phone: { $in: [phoneCheck.normalized, phoneCheck.normalized.slice(-10), `+${phoneCheck.normalized}`] } },
        { $set: { whatsappOptIn: true, whatsappOptOut: false, whatsappOptInAt: now } }
      );
    }
  }

  // Never auto-reply to incoming patient messages; record deduplication event without storing message body.
  await WebhookEvent.findOneAndUpdate(
    { event_id: eventId },
    {
      $set: {
        event_id: eventId,
        event_type: `whatsapp.message.${messageItem.type || 'unknown'}`,
        entity_id: messageId,
        status: 'processed',
      },
    },
    { upsert: true }
  );
}

async function processWebhookPayload(body) {
  if (!body || body.object !== 'whatsapp_business_account') {
    return;
  }

  const entries = Array.isArray(body.entry) ? body.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change?.value || {};
      const statuses = Array.isArray(value.statuses) ? value.statuses : [];
      for (const statusItem of statuses) {
        await handleStatusUpdate(statusItem);
      }
      const messages = Array.isArray(value.messages) ? value.messages : [];
      for (const messageItem of messages) {
        await handleIncomingMessage(messageItem);
      }
    }
  }
}

/**
 * POST /api/web/whatsapp/webhook
 * Verifies X-Hub-Signature-256 against req.rawBody and processes delivery status / opt-out events.
 */
exports.handleWebhook = async (req, res) => {
  const signature = req.headers['x-hub-signature-256'];
  const rawBody = Buffer.isBuffer(req.body)
    ? req.body
    : (req.rawBody || Buffer.from(JSON.stringify(req.body || {}), 'utf8'));

  if (!verifyMetaSignature(rawBody, signature)) {
    return res.status(401).json({ success: false, message: 'Invalid webhook signature' });
  }

  try {
    await processWebhookPayload(req.body);
  } catch (err) {
    console.error('[WhatsAppWebhook] Processing error:', err.message);
  }

  return res.status(200).json({ success: true });
};

exports.verifyMetaSignature = verifyMetaSignature;
exports.processWebhookPayload = processWebhookPayload;
