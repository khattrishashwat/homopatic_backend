const crypto = require('crypto');
const WhatsAppLog = require('../../models/WhatsAppLog');
const WhatsAppConsent = require('../../models/WhatsAppConsent');
const WebhookEvent = require('../../models/WebhookEvent');
const whatsappService = require('../../services/whatsappService');
const { normalizeWhatsAppPhone } = require('../../utils/phoneNormalizer');

const OPT_OUT_KEYWORDS = new Set(['STOP', 'UNSUBSCRIBE', 'OPTOUT', 'OPT OUT', 'CANCEL WHATSAPP', 'NO WHATSAPP']);
const OPT_IN_KEYWORDS = new Set(['START', 'UNSTOP', 'SUBSCRIBE']);
const WEBHOOK_PROCESSING_STALE_MS = 2 * 60 * 1000;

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

async function claimWebhookEvent(eventId, eventType, entityId) {
  const staleCutoff = new Date(Date.now() - WEBHOOK_PROCESSING_STALE_MS);

  const reclaimed = await WebhookEvent.findOneAndUpdate(
    {
      event_id: eventId,
      $or: [
        { status: 'failed' },
        { status: 'processing', created_at: { $lte: staleCutoff } },
      ],
    },
    {
      $set: {
        status: 'processing',
        event_type: eventType,
        entity_id: entityId,
        created_at: new Date(),
      },
      $unset: { message: 1 },
    },
    { new: true }
  );

  if (reclaimed) {
    return { claimed: true };
  }

  const existing = await WebhookEvent.findOne({ event_id: eventId }).lean();
  if (existing) {
    return { claimed: false, duplicate: true };
  }

  try {
    await WebhookEvent.create({
      event_id: eventId,
      event_type: eventType,
      entity_id: entityId,
      status: 'processing',
    });
    return { claimed: true };
  } catch (err) {
    if (err?.code === 11000) {
      return { claimed: false, duplicate: true };
    }
    throw err;
  }
}

async function markWebhookEventProcessed(eventId, eventType, entityId) {
  await WebhookEvent.updateOne(
    { event_id: eventId },
    {
      $set: {
        event_type: eventType,
        entity_id: entityId,
        status: 'processed',
      },
    }
  );
}

async function markWebhookEventFailed(eventId) {
  await WebhookEvent.updateOne(
    { event_id: eventId },
    {
      $set: {
        status: 'failed',
        message: 'Temporary processing failure',
      },
    }
  ).catch(() => {});
}

async function handleStatusUpdate(statusItem) {
  const metaMessageId = statusItem?.id;
  const status = statusItem?.status;
  if (!metaMessageId || !status) return;

  const eventId = `wa_status_${metaMessageId}_${status}_${statusItem.timestamp || ''}`;
  const eventType = `whatsapp.status.${status}`;
  const claim = await claimWebhookEvent(eventId, eventType, metaMessageId);
  if (!claim.claimed) {
    return;
  }

  try {
    const allowedStatuses = ['sent', 'delivered', 'read', 'failed'];
    if (allowedStatuses.includes(status)) {
      const tsDate = statusItem.timestamp ? new Date(Number(statusItem.timestamp) * 1000) : new Date();
      const validDate = Number.isNaN(tsDate.getTime()) ? new Date() : tsDate;

      const update = { status, metaStatus: status };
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

    await markWebhookEventProcessed(eventId, eventType, metaMessageId);
  } catch (err) {
    await markWebhookEventFailed(eventId);
    throw err;
  }
}

async function handleIncomingMessage(messageItem) {
  const messageId = messageItem?.id;
  if (!messageId) return;

  const eventId = `wa_msg_${messageId}`;
  const eventType = `whatsapp.message.${messageItem.type || 'unknown'}`;
  const claim = await claimWebhookEvent(eventId, eventType, messageId);
  if (!claim.claimed) {
    return;
  }

  try {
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
        await whatsappService.syncPatientConsentByPhone(phoneCheck.normalized, {
          whatsappOptIn: false,
          whatsappOptOut: true,
          whatsappOptOutAt: now,
        });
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
        await whatsappService.syncPatientConsentByPhone(phoneCheck.normalized, {
          whatsappOptIn: true,
          whatsappOptOut: false,
          whatsappOptInAt: now,
        });
      }
    }

    // Never auto-reply to incoming patient messages; record deduplication event without storing message body.
    await markWebhookEventProcessed(eventId, eventType, messageId);
  } catch (err) {
    await markWebhookEventFailed(eventId);
    throw err;
  }
}

function validateWebhookPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { valid: false, reason: 'Webhook payload must be a JSON object' };
  }
  if (!body.object || typeof body.object !== 'string') {
    return { valid: false, reason: 'Missing webhook object field' };
  }
  if (body.entry !== undefined && !Array.isArray(body.entry)) {
    return { valid: false, reason: 'Webhook entry field must be an array' };
  }
  return { valid: true };
}

async function processWebhookPayload(body) {
  const validation = validateWebhookPayload(body);
  if (!validation.valid) {
    const err = new Error(validation.reason);
    err.statusCode = 400;
    throw err;
  }

  if (body.object !== 'whatsapp_business_account') {
    return { ignored: true };
  }

  const entries = Array.isArray(body.entry) ? body.entry : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const changes = Array.isArray(entry.changes) ? entry.changes : [];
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
  return { ignored: false };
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

  const validation = validateWebhookPayload(req.body);
  if (!validation.valid) {
    return res.status(400).json({ success: false, message: validation.reason });
  }

  try {
    const result = await processWebhookPayload(req.body);
    return res.status(200).json({ success: true, ...(result?.ignored ? { ignored: true } : {}) });
  } catch (err) {
    if (err.statusCode === 400) {
      return res.status(400).json({ success: false, message: err.message });
    }
    console.error('[WhatsAppWebhook] Processing error:', err.message);
    return res.status(500).json({ success: false, message: 'Temporary webhook processing error' });
  }
};

exports.verifyMetaSignature = verifyMetaSignature;
exports.validateWebhookPayload = validateWebhookPayload;
exports.processWebhookPayload = processWebhookPayload;
