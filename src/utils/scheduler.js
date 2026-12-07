const cron = require('node-cron');
const slotService = require('../services/slotService');
const Appointment = require('../models/Appointment');
const Order = require('../models/Order');
const Slot = require('../models/Slot');
const Payment = require('../models/Payment');
const paymentService = require('../services/paymentService');
const notificationService = require('../services/notificationService');
const whatsappService = require('../services/whatsappService');
const emailService = require('../services/emailService');

const REMINDER_DEFAULT_HOURS = 24;
const REMINDER_CLAIM_STALE_MS = 10 * 60 * 1000;
const ORDER_PENDING_MIN_AGE_MS = 10 * 60 * 1000;
const ORDER_PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function getReminderConfig() {
  const enabledRaw = String(process.env.SEND_APPOINTMENT_REMINDERS ?? 'true').trim().toLowerCase();
  const enabled = enabledRaw !== 'false' && enabledRaw !== '0';
  const parsedHours = Number(process.env.REMINDER_HOURS_BEFORE);
  const targetHours = Number.isFinite(parsedHours) && parsedHours > 1 ? parsedHours : REMINDER_DEFAULT_HOURS;
  return {
    enabled,
    minHours: Math.max(0.5, targetHours - 1),
    maxHours: targetHours + 0.5,
  };
}

const releaseAbandonedPendingAppointments = async () => {
  try {
    const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
    const expiredAppointments = await Appointment.find({
      status: 'pending',
      payment_status: 'pending',
      paymentMethod: 'online',
      createdAt: { $lte: fifteenMinutesAgo },
    });

    for (const appt of expiredAppointments) {
      // Safety guard: Verify no successful captured payment exists for this appointment
      const capturedPayment = await Payment.findOne({
        $or: [
          { appointment: appt._id, status: 'captured' },
          ...(appt.razorpayOrderId ? [{ razorpay_order_id: appt.razorpayOrderId, status: 'captured' }] : []),
        ],
      });

      if (capturedPayment) {
        // Auto-heal appointment instead of cancelling!
        appt.payment_status = 'paid';
        appt.status = 'confirmed';
        if (capturedPayment.razorpay_payment_id) {
          appt.razorpayPaymentId = capturedPayment.razorpay_payment_id;
        }
        await appt.save();
        console.log(`[Scheduler] Auto-healed appointment ${appt._id} from captured payment.`);
        continue;
      }

      // Safe to cancel genuinely abandoned reservation
      appt.status = 'cancelled';
      await appt.save();
      if (appt.slot) {
        const otherActive = await Appointment.findOne({
          _id: { $ne: appt._id },
          slot: appt.slot,
          status: { $in: ['confirmed', 'pending'] },
        });
        if (!otherActive) {
          await Slot.findByIdAndUpdate(appt.slot, { available: true });
        }
      }
    }
  } catch (error) {
    console.error('Abandoned pending appointment release failed:', error.message);
  }
};

const generateWeekendSlots = async () => {
  try {
    await slotService.generateWeekendSlots();
  } catch (error) {
    console.error('Weekend slot generation failed:', error.message);
  }
};

/**
 * Sends 24-hour appointment reminders using a rolling UTC slot window and atomic MongoDB claim locking.
 * Safe across restarts, timezones, rescheduled appointments, and multi-instance deployments.
 */
const sendAppointmentReminders = async (options = {}) => {
  try {
    const reminderCfg = getReminderConfig();
    if (!reminderCfg.enabled && !options.ignoreEnvToggle) {
      return { checked: 0, sent: 0, skipped: 'reminders_disabled_by_env' };
    }

    const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
    const windowStart = new Date(nowMs + reminderCfg.minHours * 60 * 60 * 1000);
    const windowEnd = new Date(nowMs + reminderCfg.maxHours * 60 * 60 * 1000);
    const staleClaimCutoff = new Date(nowMs - REMINDER_CLAIM_STALE_MS);

    const matchingSlots = await Slot.find({
      startTime: { $gte: windowStart, $lte: windowEnd },
    }).select('_id');

    if (!matchingSlots.length) {
      return { checked: 0, sent: 0 };
    }

    const slotIds = matchingSlots.map((s) => s._id);
    const candidates = await Appointment.find({
      status: 'confirmed',
      slot: { $in: slotIds },
      reminder24hSentAt: null,
      reminder24hFailedAt: null,
      $or: [
        { reminder24hClaimedAt: null },
        { reminder24hClaimedAt: { $lte: staleClaimCutoff } },
      ],
    }).select('_id');

    let sentCount = 0;

    for (const candidate of candidates) {
      // Atomic single-winner claim across processes
      const claimed = await Appointment.findOneAndUpdate(
        {
          _id: candidate._id,
          status: 'confirmed',
          slot: { $in: slotIds },
          reminder24hSentAt: null,
          reminder24hFailedAt: null,
          $or: [
            { reminder24hClaimedAt: null },
            { reminder24hClaimedAt: { $lte: staleClaimCutoff } },
          ],
        },
        { $set: { reminder24hClaimedAt: new Date(nowMs) } },
        { new: true }
      ).populate('slot patient');

      if (!claimed || !claimed.slot?.startTime) continue;

      const recipient = claimed.patient?.name || claimed.patientName || 'patient';
      const istTimeLabel = new Date(claimed.slot.startTime).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        dateStyle: 'medium',
        timeStyle: 'short',
      });
      const message = `Reminder: You have an appointment scheduled on ${istTimeLabel} (${claimed.consultation_type}).`;

      // Email + In-App notification (deduplicated separately so WhatsApp retries never duplicate emails)
      const emailClaimed = await Appointment.findOneAndUpdate(
        { _id: claimed._id, reminderEmailSentAt: null },
        { $set: { reminderEmailSentAt: new Date(nowMs) } },
        { new: true }
      ).catch(() => null);

      if (emailClaimed) {
        await notificationService
          .createNotification(claimed.user, 'Appointment Reminder', message)
          .catch((err) => console.log('[Scheduler Reminder Notification Error]:', err.message));

        const email = claimed.patientEmail || claimed.patient?.email;
        if (email) {
          await emailService
            .sendAppointmentReminder(claimed, {
              name: recipient,
              email,
              _id: claimed.user,
            })
            .catch((err) => console.log('[Scheduler Appointment Reminder Email Error]:', err.message));
        }
      }

      // Customer-only WhatsApp 24-hour reminder
      const waService = options.whatsappService || whatsappService;
      const waRes = await waService
        .sendAppointmentReminder24h(claimed, claimed.slot)
        .catch((err) => ({ success: false, transientFailure: true, errorMessage: err.message }));

      if (waRes?.sent) {
        await Appointment.findByIdAndUpdate(claimed._id, {
          $set: {
            reminder24hSentAt: new Date(),
            reminder24hClaimedAt: null,
          },
        }).catch(() => {});
        sentCount++;
      } else if (waRes?.releaseClaim || waRes?.transientFailure) {
        // Release claim without marking reminder24hSentAt so future ticks retry when enabled/healthy
        await Appointment.findByIdAndUpdate(claimed._id, {
          $set: { reminder24hClaimedAt: null },
        }).catch(() => {});
      } else {
        // Permanent failure or permanent customer-level skip (no consent / opted out / invalid phone)
        await Appointment.findByIdAndUpdate(claimed._id, {
          $set: {
            reminder24hFailedAt: new Date(),
            reminder24hClaimedAt: null,
          },
        }).catch(() => {});
      }
    }

    if (sentCount > 0) {
      console.log(`[Scheduler] 24h WhatsApp reminders sent: ${sentCount}`);
    }
    return { checked: candidates.length, sent: sentCount };
  } catch (error) {
    console.error('Appointment reminder scheduler failed:', error.message);
    return { checked: 0, sent: 0, error: error.message };
  }
};

/**
 * Delayed check for pending product orders (10 min to 24h old) to send customer-only payment pending WhatsApp.
 * Excludes zero-total orders and avoids interrupting customers during active Razorpay checkout.
 */
const sendPendingOrderPaymentReminders = async (options = {}) => {
  try {
    const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
    const minAgeCutoff = new Date(nowMs - ORDER_PENDING_MIN_AGE_MS);
    const maxAgeCutoff = new Date(nowMs - ORDER_PENDING_MAX_AGE_MS);

    const candidates = await Order.find({
      payment_status: 'pending',
      order_status: 'pending',
      total: { $gt: 0 },
      pendingPaymentWhatsappSentAt: null,
      pendingPaymentWhatsappFailedAt: null,
      created_at: { $gte: maxAgeCutoff, $lte: minAgeCutoff },
    })
      .limit(25)
      .select('_id');

    let sentCount = 0;

    for (const candidate of candidates) {
      const claimed = await Order.findOneAndUpdate(
        {
          _id: candidate._id,
          payment_status: 'pending',
          order_status: 'pending',
          total: { $gt: 0 },
          pendingPaymentWhatsappSentAt: null,
          pendingPaymentWhatsappFailedAt: null,
        },
        { $set: { pendingPaymentWhatsappSentAt: new Date(nowMs) } },
        { new: true }
      );

      if (!claimed) continue;

      // Safety guard: skip if payment was actually captured on Razorpay/Payment record
      const capturedPayment = await Payment.findOne({
        $or: [
          { order: claimed._id, status: 'captured' },
          ...(claimed.razorpay_order_id ? [{ razorpay_order_id: claimed.razorpay_order_id, status: 'captured' }] : []),
        ],
      }).lean();

      if (capturedPayment) {
        await Order.findByIdAndUpdate(claimed._id, {
          $set: { pendingPaymentWhatsappSentAt: null },
        }).catch(() => {});
        continue;
      }

      const waService = options.whatsappService || whatsappService;
      const waRes = await waService
        .sendOrderPaymentPending(claimed)
        .catch((err) => ({ success: false, transientFailure: true, errorMessage: err.message }));

      if (waRes?.sent) {
        sentCount++;
      } else if (waRes?.releaseClaim || waRes?.transientFailure) {
        await Order.findByIdAndUpdate(claimed._id, {
          $set: { pendingPaymentWhatsappSentAt: null },
        }).catch(() => {});
      } else {
        await Order.findByIdAndUpdate(claimed._id, {
          $set: {
            pendingPaymentWhatsappSentAt: null,
            pendingPaymentWhatsappFailedAt: new Date(),
          },
        }).catch(() => {});
      }
    }

    return { checked: candidates.length, sent: sentCount };
  } catch (error) {
    console.error('[Scheduler] Pending order WhatsApp check failed:', error.message);
    return { checked: 0, sent: 0, error: error.message };
  }
};

const sendWhatsAppRetries = async (options = {}) => {
  try {
    const waService = options.whatsappService || whatsappService;
    return await waService.processPendingRetries(options);
  } catch (error) {
    console.error('[Scheduler] WhatsApp retry processor failed:', error.message);
    return { checked: 0, retried: 0, sent: 0, superseded: 0, error: error.message };
  }
};

exports.scheduleDailyReports = () => {
  cron.schedule('0 0 * * *', () => {
    console.log('Running daily report scheduler');
  });
};

exports.scheduleSlotGeneration = () => {
  // Check and release abandoned pending reservations and process due reminders/retries safely on boot
  releaseAbandonedPendingAppointments();
  sendAppointmentReminders();
  sendPendingOrderPaymentReminders();
  sendWhatsAppRetries();

  // Process scheduled WhatsApp transient-failure retries every 2 minutes
  cron.schedule('*/2 * * * *', () => {
    sendWhatsAppRetries();
  });

  // Run abandoned appointment release and delayed pending-order checks every 5 minutes
  cron.schedule('*/5 * * * *', () => {
    releaseAbandonedPendingAppointments();
    sendPendingOrderPaymentReminders();
  });

  // Run payment reconciliation every 10 minutes
  cron.schedule('*/10 * * * *', async () => {
    try {
      await paymentService.reconcilePendingPayments(20);
    } catch (err) {
      console.error('[Scheduler] Payment reconciliation error:', err.message);
    }
  });

  // Run rolling 24-hour appointment reminder check every 15 minutes
  cron.schedule('*/15 * * * *', () => {
    sendAppointmentReminders();
  });
};

exports.releaseAbandonedPendingAppointments = releaseAbandonedPendingAppointments;
exports.sendAppointmentReminders = sendAppointmentReminders;
exports.sendPendingOrderPaymentReminders = sendPendingOrderPaymentReminders;
exports.sendWhatsAppRetries = sendWhatsAppRetries;
exports.getReminderConfig = getReminderConfig;
exports.generateWeekendSlots = generateWeekendSlots;
