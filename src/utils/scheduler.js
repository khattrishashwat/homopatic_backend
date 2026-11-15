const cron = require('node-cron');
const slotService = require('../services/slotService');
const Appointment = require('../models/Appointment');
const Slot = require('../models/Slot');
const Payment = require('../models/Payment');
const paymentService = require('../services/paymentService');
const notificationService = require('../services/notificationService');
const whatsappService = require('../services/whatsappService');
const emailService = require('../services/emailService');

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
    const result = await slotService.generateWeekendSlots();
  } catch (error) {
    console.error('Weekend slot generation failed:', error.message);
  }
};

const sendAppointmentReminders = async () => {
  try {
    const now = new Date();
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    tomorrow.setHours(0, 0, 0, 0);
    const tomorrowEnd = new Date(tomorrow);
    tomorrowEnd.setHours(23, 59, 59, 999);

    const appointments = await Appointment.find({ status: 'confirmed' }).populate('slot patient');
    const reminders = appointments.filter((appointment) => {
      if (!appointment.slot || !appointment.slot.startTime) return false;
      const start = new Date(appointment.slot.startTime);
      return start >= tomorrow && start <= tomorrowEnd;
    });

    for (const appointment of reminders) {
      const recipient = appointment.patient?.name || appointment.patientName || 'patient';
      const message = `Reminder: You have an appointment scheduled on ${new Date(appointment.slot.startTime).toLocaleString()} (${appointment.consultation_type}).`;
      await notificationService.createNotification(
        appointment.user,
        'Appointment Reminder',
        message,
      );

      const phone = appointment.patientPhone || appointment.patient?.phone;
      if (phone) {
        await whatsappService.sendWhatsAppMessage({
          to: phone,
          body: `Hello ${recipient},\n${message}`,
        });
      }

      // Email reminder via Nodemailer
      const email = appointment.patientEmail || appointment.patient?.email;
      if (email) {
        await emailService.sendAppointmentReminder(appointment, {
          name: recipient,
          email,
          _id: appointment.user,
        }).catch((err) => console.log('[Scheduler Appointment Reminder Email Error]:', err.message));
      }
    }

    console.log(`Appointment reminder scheduler sent ${reminders.length} reminders`);
  } catch (error) {
    console.error('Appointment reminder scheduler failed:', error.message);
  }
};

exports.scheduleDailyReports = () => {
  cron.schedule('0 0 * * *', () => {
    console.log('Running daily report scheduler');
  });
};

exports.scheduleSlotGeneration = () => {
  // Check and release any abandoned pending online reservations on boot
  releaseAbandonedPendingAppointments();
  sendAppointmentReminders();

  // Run abandoned reservation release every 5 minutes
  cron.schedule('*/5 * * * *', () => {
    releaseAbandonedPendingAppointments();
  });

  // Run payment reconciliation every 10 minutes
  cron.schedule('*/10 * * * *', async () => {
    try {
      await paymentService.reconcilePendingPayments(20);
    } catch (err) {
      console.error('[Scheduler] Payment reconciliation error:', err.message);
    }
  });

  // Run daily appointment reminders at midnight
  cron.schedule('0 0 * * *', () => {
    sendAppointmentReminders();
  });
};

exports.releaseAbandonedPendingAppointments = releaseAbandonedPendingAppointments;
