const Appointment = require('../models/Appointment');
const Slot = require('../models/Slot');
const SiteSettings = require('../models/SiteSettings');
const Patient = require('../models/Patient');
const Payment = require('../models/Payment');
const patientService = require('../modules/patients/patient.service');
const paymentService = require('./paymentService');
const emailService = require('./emailService');
const whatsappService = require('./whatsappService');
const { calculateAppointmentPricing, getEffectivePricingConfig } = require('../constants/pricing');

const validateAppointmentStatus = (status) => {
  const allowed = ['pending', 'confirmed', 'rejected', 'cancelled', 'completed', 'missed'];
  if (!allowed.includes(status)) {
    const error = new Error(`Status must be one of: ${allowed.join(', ')}`);
    error.statusCode = 400;
    throw error;
  }
};

const validateConsultationType = (type) => {
  const allowed = ['online', 'offline'];
  if (!allowed.includes(type)) {
    const error = new Error(`Consultation type must be one of: ${allowed.join(', ')}`);
    error.statusCode = 400;
    throw error;
  }
};

const releaseSlotIfUnused = async (appointment) => {
  if (!appointment?.slot) return;
  const slotId = appointment.slot._id || appointment.slot;
  const otherActive = await Appointment.findOne({
    _id: { $ne: appointment._id },
    slot: slotId,
    status: { $in: ['confirmed', 'pending'] },
  });
  if (!otherActive) {
    await Slot.findByIdAndUpdate(slotId, { available: true });
  }
};

const shouldKeepClaim = (waRes) => {
  if (!waRes) return false;
  if (waRes.sent) return true;
  if (waRes.transientFailure && waRes.logId && waRes.retryStatus === 'scheduled') return true;
  return false;
};

const claimAndNotifyAppointmentWhatsApp = async (appointmentId, claimField, senderFn, logLabel) => {
  try {
    const claimed = await Appointment.findOneAndUpdate(
      { _id: appointmentId, [claimField]: null },
      { $set: { [claimField]: new Date() } },
      { new: true }
    ).populate('slot patient');
    if (!claimed) return null;

    const waRes = await senderFn(claimed).catch((e) => {
      console.log(`[Notification ${logLabel} WhatsApp Error]:`, e.message);
      return { success: false, transientFailure: true };
    });

    if (!shouldKeepClaim(waRes)) {
      await Appointment.findByIdAndUpdate(claimed._id, {
        $set: { [claimField]: null },
      }).catch(() => {});
    }
    return waRes;
  } catch (e) {
    console.log(`[Notification ${logLabel} WhatsApp Error]:`, e.message);
    return null;
  }
};

const sendBookingNotifications = async (appointment, slot) => {
  try {
    let populatedAppt = appointment;
    if (!populatedAppt.patient || typeof populatedAppt.patient !== 'object' || !populatedAppt.customerId) {
      const fresh = await Appointment.findById(appointment._id).populate('patient slot').lean().catch(() => null);
      if (fresh) populatedAppt = fresh;
    }

    const resolvedSlot = slot || populatedAppt.slot;

    // 1. Customer-only WhatsApp Confirmation (idempotent claim; never send WhatsApp to Admin)
    const patientPhone = populatedAppt.patientPhone || populatedAppt.patient?.phone;
    if (patientPhone && populatedAppt._id) {
      const claimed = await Appointment.findOneAndUpdate(
        { _id: populatedAppt._id, confirmationWhatsappSentAt: null },
        { $set: { confirmationWhatsappSentAt: new Date() } },
        { new: true }
      ).catch(() => null);

      if (claimed) {
        const waRes = await whatsappService
          .sendAppointmentConfirmation(populatedAppt, resolvedSlot)
          .catch((e) => {
            console.log('[Notification WhatsApp Patient Error]:', e.message);
            return { success: false, transientFailure: true };
          });

        if (!shouldKeepClaim(waRes)) {
          await Appointment.findByIdAndUpdate(populatedAppt._id, {
            $set: { confirmationWhatsappSentAt: null },
          }).catch(() => {});
        }
      }
    }

    // 2. Email to Patient and Clinic Admin via Nodemailer (unchanged)
    await emailService.sendAppointmentBookingEmails(populatedAppt, resolvedSlot)
      .catch((e) => console.log('[Notification Email Booking Error]:', e.message));
  } catch (error) {
    console.error('[sendBookingNotifications error]:', error.message);
  }
};

exports.sendBookingNotifications = sendBookingNotifications;

exports.notifyAppointmentCancelled = async (appointmentOrId, options = {}) => {
  try {
    const apptId = appointmentOrId?._id || appointmentOrId;
    if (!apptId) return null;

    const claimed = await Appointment.findOneAndUpdate(
      { _id: apptId, cancellationWhatsappSentAt: null },
      { $set: { cancellationWhatsappSentAt: new Date() } },
      { new: true }
    ).populate('slot patient');

    if (!claimed) return null;

    let isPaid = options.isPaidOverride;
    if (isPaid === undefined) {
      const hasPaidRecord = Boolean(claimed.razorpayPaymentId) || Boolean(
        await Payment.exists({ appointment: claimed._id, status: { $in: ['captured', 'refunded'] } })
      );
      isPaid = claimed.payment_status === 'paid' || claimed.payment_status === 'refunded' || hasPaidRecord;
    }

    const waRes = await (isPaid
      ? whatsappService.sendAppointmentCancelledPaid(claimed, claimed.slot)
      : whatsappService.sendAppointmentCancelledUnpaid(claimed, claimed.slot)
    ).catch((e) => {
      console.log('[Notification Cancelled WhatsApp Error]:', e.message);
      return { success: false, transientFailure: true };
    });

    if (!shouldKeepClaim(waRes)) {
      await Appointment.findByIdAndUpdate(claimed._id, {
        $set: { cancellationWhatsappSentAt: null },
      }).catch(() => {});
    }

    return waRes;
  } catch (error) {
    console.error('[notifyAppointmentCancelled error]:', error.message);
    return null;
  }
};

exports.bookAppointment = async (data) => {
  if (!data.name || !data.name.trim()) {
    const error = new Error('Patient name is required');
    error.statusCode = 400;
    throw error;
  }

  if (!data.email && !data.phone) {
    const error = new Error('Email or phone is required');
    error.statusCode = 400;
    throw error;
  }

  // 1. Initial check & past slot validation
  const slotCheck = await Slot.findById(data.slotId);
  if (!slotCheck) {
    const error = new Error('Selected slot is not available');
    error.statusCode = 400;
    throw error;
  }

  if (new Date(slotCheck.startTime).getTime() <= Date.now()) {
    const error = new Error('Cannot book an appointment for a past time slot');
    error.statusCode = 400;
    throw error;
  }

  // 2. Atomic slot reservation to prevent race conditions & double-booking
  const slot = await Slot.findOneAndUpdate(
    {
      _id: data.slotId,
      available: true,
      startTime: { $gt: new Date() },
    },
    { $set: { available: false } },
    { new: true }
  );

  if (!slot) {
    const error = new Error('Selected slot is already booked or no longer available');
    error.statusCode = 400;
    throw error;
  }

  // Secondary double booking prevention check
  const existingActive = await Appointment.findOne({
    slot: slot._id,
    status: { $in: ['confirmed', 'pending'] },
  });
  if (existingActive) {
    await Slot.findByIdAndUpdate(slot._id, { available: true });
    const error = new Error('Selected slot is already booked');
    error.statusCode = 400;
    throw error;
  }

  // 1. Resolve and validate Booking Type & Plan Type
  const rawBookingType = data.bookingType || data.consultationType || data.consultation_type || 'ONLINE';
  const bookingType = String(rawBookingType).trim().toUpperCase() === 'OFFLINE' ? 'OFFLINE' : 'ONLINE';
  const consultationType = bookingType.toLowerCase();

  let planType = data.planType;
  if (!planType && data.medicineDuration) {
    if (data.medicineDuration === '15_days' || data.medicineDuration === '7_days') planType = 'FIFTEEN_DAYS';
    else if (data.medicineDuration === '30_days' || data.medicineDuration === '1_month') planType = 'ONE_MONTH';
  }
  if (planType === 'SEVEN_DAYS') {
    planType = 'FIFTEEN_DAYS';
  }

  // Fetch optional dynamic pricing overrides from SiteSettings
  const siteSettings = await SiteSettings.findOne().lean().catch(() => null);
  const pricingSettings = siteSettings?.appointment_settings?.pricing;

  // Authoritative server-side price calculation (never trusts client amount)
  const pricing = calculateAppointmentPricing({
    bookingType,
    planType,
    pricingSettings,
  });

  if (slot.bookingType && slot.bookingType !== 'both' && slot.bookingType !== consultationType) {
    await Slot.findByIdAndUpdate(slot._id, { available: true });
    const error = new Error(`This time slot is configured for ${slot.bookingType} bookings only.`);
    error.statusCode = 400;
    throw error;
  }

  // Payment Method:
  // For ONLINE: strictly online payment
  // For OFFLINE: user can choose online (Razorpay) or offline (pay at clinic)
  const paymentMethod = bookingType === 'ONLINE'
    ? 'online'
    : (data.paymentMethod || data.payment_method || 'offline').toLowerCase();
  const isOnlinePayment = paymentMethod === 'online';

  const finalConcern = data.concern || data.reason || 'General Consultation';
  const customConcern = data.customConcern || '';
  const finalReason = finalConcern === 'Other' && customConcern ? `Other: ${customConcern}` : finalConcern;

  // Resolve or create official clinic Patient profile (MD'sH/xxx/01)
  const { patientDoc } = await resolveOrCreateClinicPatient(data);

  const rawPhone = data.phone ? String(data.phone).trim() : (patientDoc?.phone || '');
  const patientObjectId = patientDoc ? patientDoc._id : (data.patientId || undefined);
  const officialPatientId = patientDoc ? patientDoc.patientId : (data.customerId || undefined);

  if (data.whatsappOptIn && rawPhone) {
    await whatsappService.recordWhatsAppConsent({
      phone: rawPhone,
      optIn: true,
      source: 'appointment_form',
    }).catch((err) => console.warn('[WhatsApp consent record non-fatal]:', err.message));
  }

  const slotDate = slot.startTime ? new Date(slot.startTime) : new Date();
  const slotTimeStr = slot.startTime
    ? new Date(slot.startTime).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true })
    : 'Scheduled';

  const appointment = await Appointment.create({
    user: data.userId,
    patient: patientObjectId,
    patientName: data.name.trim(),
    patientEmail: data.email ? data.email.trim() : undefined,
    patientPhone: data.phone ? data.phone.trim() : undefined,
    whatsappOptIn: Boolean(data.whatsappOptIn),
    whatsappOptInAt: data.whatsappOptIn ? new Date() : undefined,
    slot: slot._id,
    status: 'pending',
    payment_status: 'pending',
    paymentMethod,
    bookingType: pricing.bookingType,
    planType: pricing.planType,
    planDuration: pricing.planDuration,
    baseAmount: pricing.baseAmount,
    deliveryCharge: pricing.deliveryCharge,
    totalAmount: pricing.totalAmount,
    amount: pricing.totalAmount, // backward compatibility
    concern: finalConcern,
    customConcern,
    reason: finalReason,
    address: data.address ? data.address.trim() : undefined,
    city: data.city ? data.city.trim() : undefined,
    pincode: data.pincode ? data.pincode.trim() : undefined,
    medicineDuration: (pricing.planType === 'FIFTEEN_DAYS' || pricing.planType === 'SEVEN_DAYS')
      ? '15_days'
      : (pricing.planType === 'ONE_MONTH' ? '30_days' : undefined),
    courierCharge: 0,
    age: data.age ? Number(data.age) : (patientDoc?.age || undefined),
    consultation_type: consultationType,
    appointmentDate: slotDate,
    appointmentTime: slotTimeStr,
    customerId: officialPatientId,
    leadId: data.leadId || undefined,
    notes: data.notes || (bookingType === 'ONLINE'
      ? `Online Appointment | Plan: ${pricing.planLabel} (₹${pricing.baseAmount}) | Delivery: Included | Address: ${data.address || '-'}, ${data.city || '-'} - ${data.pincode || '-'}`
      : `Offline Appointment (₹${pricing.baseAmount}) | City: ${data.city || '-'}`),
  });

  const populated = await appointment.populate('slot patient');

  if (isOnlinePayment) {
    try {
      const razorpayOrder = await paymentService.createOrder({
        amount: pricing.totalAmount, // Strictly backend calculated
        appointmentId: appointment._id,
        patientId: patientObjectId,
        userId: data.userId,
        customerName: appointment.patientName,
        customerEmail: appointment.patientEmail,
        customerPhone: appointment.patientPhone,
        description: bookingType === 'ONLINE'
          ? `Online Appointment (${pricing.planLabel})`
          : 'Offline Clinic Appointment',
      });

      appointment.razorpayOrderId = razorpayOrder.orderId;
      await appointment.save();

      return {
        appointment: populated,
        razorpayOrder,
      };
    } catch (orderError) {
      // Rollback: delete unconfirmed appointment and restore slot availability
      await Appointment.findByIdAndDelete(appointment._id);
      await Slot.findByIdAndUpdate(slot._id, { available: true });
      throw orderError;
    }
  }

  // Offline payment: dispatch notifications immediately
  sendBookingNotifications(populated, slot);

  return {
    appointment: populated,
  };
};

exports.verifyAppointmentPayment = async ({ appointmentId, razorpay_order_id, razorpay_payment_id, razorpay_signature }) => {
  const appointment = await Appointment.findById(appointmentId).populate('slot patient');
  if (!appointment) {
    const error = new Error('Appointment not found');
    error.statusCode = 404;
    throw error;
  }

  await paymentService.verifyPayment({
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    appointmentId: appointment._id,
    amount: appointment.totalAmount !== undefined ? appointment.totalAmount : appointment.amount,
  });

  const wasConfirmed = appointment.status === 'confirmed' && appointment.payment_status === 'paid';

  appointment.payment_status = 'paid';
  appointment.status = 'confirmed';
  appointment.razorpayOrderId = razorpay_order_id;
  appointment.razorpayPaymentId = razorpay_payment_id;
  appointment.razorpaySignature = razorpay_signature;
  await appointment.save();

  // Ensure slot reservation is preserved
  if (appointment.slot) {
    const slotId = appointment.slot._id || appointment.slot;
    await Slot.findByIdAndUpdate(slotId, { available: false });
  }

  // Send confirmation notifications only on first confirmation
  if (!wasConfirmed) {
    sendBookingNotifications(appointment, appointment.slot);
  }

  return appointment;
};

exports.getUserAppointments = async (filters = {}) => {
  const query = {};

  if (filters.userId) {
    query.user = filters.userId;
  }

  if (filters.patientId) {
    query.patient = filters.patientId;
  }

  if (filters.email) {
    query.patientEmail = filters.email;
  }

  if (filters.phone) {
    query.patientPhone = filters.phone;
  }

  if (filters.status) {
    query.status = filters.status;
  }

  return Appointment.find(query).populate('slot patient');
};

exports.getAppointmentById = async (id) => {
  const appointment = await Appointment.findById(id).populate('slot patient');
  if (!appointment) {
    const error = new Error('Appointment not found');
    error.statusCode = 404;
    throw error;
  }
  return appointment;
};

exports.getAllAppointments = async (filters = {}) => {
  const query = {};

  if (filters.status) query.status = filters.status;
  if (filters.consultation_type) {
    query.$or = [
      { consultation_type: filters.consultation_type.toLowerCase() },
      { bookingType: filters.consultation_type.toUpperCase() },
    ];
  }
  if (filters.bookingType) {
    query.bookingType = { $regex: new RegExp(`^${filters.bookingType}$`, 'i') };
  }
  if (filters.planType) {
    query.planType = filters.planType;
  }
  if (filters.payment_status) {
    query.payment_status = filters.payment_status;
  }

  if (filters.startDate || filters.endDate) {
    const dateQuery = {};
    if (filters.startDate) {
      const start = new Date(filters.startDate);
      start.setHours(0, 0, 0, 0);
      dateQuery.$gte = start;
    }
    if (filters.endDate) {
      const end = new Date(filters.endDate);
      end.setHours(23, 59, 59, 999);
      dateQuery.$lte = end;
    }
    query.$or = [
      { appointmentDate: dateQuery },
      { createdAt: dateQuery },
    ];
  }

  return Appointment.find(query).sort({ createdAt: -1 }).populate('user slot patient');
};

exports.cancelAppointment = async (id, options = {}) => {
  const { reason, isRefund = false, allowIdempotent = false } = options;
  const appointment = await Appointment.findById(id);
  if (!appointment) {
    const error = new Error('Appointment not found');
    error.statusCode = 404;
    throw error;
  }

  const previousStatus = appointment.status;
  const wasAlreadyCancelled = previousStatus === 'cancelled';

  if (!isRefund && !allowIdempotent) {
    if (previousStatus === 'completed') {
      const error = new Error('Completed appointments cannot be cancelled');
      error.statusCode = 400;
      throw error;
    }
    if (wasAlreadyCancelled) {
      const error = new Error('Appointment is already cancelled');
      error.statusCode = 400;
      throw error;
    }
  }

  let changed = false;
  if (!wasAlreadyCancelled) {
    appointment.status = 'cancelled';
    changed = true;
  }

  if (isRefund && appointment.payment_status !== 'refunded') {
    appointment.payment_status = 'refunded';
    changed = true;
  }

  if (reason && String(reason).trim()) {
    const trimmedReason = String(reason).trim();
    if (!appointment.reason) {
      appointment.reason = trimmedReason;
    } else if (!String(appointment.notes || '').includes(trimmedReason)) {
      appointment.notes = appointment.notes
        ? `${appointment.notes}\n[Cancellation]: ${trimmedReason}`
        : `[Cancellation]: ${trimmedReason}`;
    }
    changed = true;
  }

  if (changed) {
    await appointment.save();
  }

  // Always ensure reserved slot is released when cancelled
  await releaseSlotIfUnused(appointment);

  // Dispatch cancellation email only on first transition into cancelled state
  if (!wasAlreadyCancelled) {
    appointment.populate('slot patient').then((pop) => {
      emailService.sendAppointmentStatusEmail(pop || appointment, 'cancelled')
        .catch((e) => console.log('[Notification Cancellation Email Error]:', e.message));
    }).catch(() => {});
  }

  // Trigger customer-only WhatsApp cancellation notification (idempotent via cancellationWhatsappSentAt)
  exports.notifyAppointmentCancelled(appointment._id, {
    isPaidOverride: isRefund ? true : undefined,
  }).catch(() => {});

  return appointment;
};

exports.cancelAppointmentFromRefund = async (appointmentId, options = {}) => {
  if (!appointmentId) return null;
  const existing = await Appointment.findById(appointmentId);
  if (!existing) return null;
  return exports.cancelAppointment(appointmentId, {
    reason: options.reason || 'Payment refunded',
    isRefund: true,
    allowIdempotent: true,
  });
};

exports.updateAppointmentStatus = async (id, status, options = {}) => {
  validateAppointmentStatus(status);

  if (status === 'cancelled') {
    return exports.cancelAppointment(id, {
      reason: options.reason,
      allowIdempotent: Boolean(options.allowIdempotent),
    });
  }

  const appointment = await Appointment.findById(id);
  if (!appointment) {
    const error = new Error('Appointment not found');
    error.statusCode = 404;
    throw error;
  }

  const previousStatus = appointment.status;
  appointment.status = status;
  await appointment.save();

  // If status is rejected, release the slot for new patient bookings
  if (status === 'rejected' && ['pending', 'confirmed'].includes(previousStatus)) {
    await releaseSlotIfUnused(appointment);
  }

  // Dispatch status update notifications to Admin (email) and Patient (email + WhatsApp)
  if (previousStatus !== status) {
    appointment.populate('slot patient').then((pop) => {
      emailService.sendAppointmentStatusEmail(pop || appointment, status)
        .catch((e) => console.log('[Notification Status Email Error]:', e.message));
    }).catch(() => {});

    if (status === 'missed') {
      claimAndNotifyAppointmentWhatsApp(
        appointment._id,
        'missedWhatsappSentAt',
        (claimed) => whatsappService.sendAppointmentMissed(claimed, claimed.slot),
        'Missed'
      );
    } else if (status === 'completed') {
      claimAndNotifyAppointmentWhatsApp(
        appointment._id,
        'completedWhatsappSentAt',
        (claimed) => whatsappService.sendAppointmentCompleted(claimed, claimed.slot),
        'Completed'
      );
    }
  }

  return appointment;
};

exports.rescheduleAppointment = async (id, newSlotId, reason) => {
  const appointment = await Appointment.findById(id);
  if (!appointment) {
    const error = new Error('Appointment not found');
    error.statusCode = 404;
    throw error;
  }

  const slot = await Slot.findById(newSlotId);
  if (!slot || !slot.available) {
    const error = new Error('Target slot is not available');
    error.statusCode = 400;
    throw error;
  }

  const consultationType = appointment.consultation_type || (String(appointment.bookingType).toLowerCase() === 'offline' ? 'offline' : 'online');
  if (slot.bookingType && slot.bookingType !== 'both' && slot.bookingType !== consultationType) {
    const error = new Error(`Target slot is configured for ${slot.bookingType} bookings only.`);
    error.statusCode = 400;
    throw error;
  }

  const previousSlot = appointment.slot;
  appointment.reschedule_history = appointment.reschedule_history || [];
  appointment.reschedule_history.push({
    from_slot: previousSlot,
    to_slot: slot._id,
    requested_at: new Date(),
    status: 'approved',
    reason,
  });
  appointment.slot = slot._id;
  appointment.status = 'confirmed';
  if (slot.startTime) {
    appointment.appointmentDate = new Date(slot.startTime);
    appointment.appointmentTime = new Date(slot.startTime).toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  }
  // Reset 24h reminder flags so rescheduled appointments receive a fresh reminder for the new slot
  appointment.reminder24hSentAt = null;
  appointment.reminder24hClaimedAt = null;
  appointment.reminderEmailSentAt = null;

  slot.available = false;
  await slot.save();

  if (previousSlot) {
    await Slot.findByIdAndUpdate(previousSlot, { available: true });
  }

  const saved = await appointment.save();

  // Dispatch reschedule email & WhatsApp notification to Patient
  saved.populate('slot patient').then((pop) => {
    emailService.sendAppointmentRescheduleEmail(pop || saved, slot, previousSlot, reason)
      .catch((e) => console.log('[Notification Reschedule Email Error]:', e.message));
    whatsappService.sendAppointmentRescheduled(pop || saved, slot)
      .catch((e) => console.log('[Notification Reschedule WhatsApp Error]:', e.message));
  }).catch(() => {});

  return saved;
};

exports.setConsultationMode = async (id, consultationType) => {
  validateConsultationType(consultationType);

  const appointment = await Appointment.findById(id);
  if (!appointment) {
    const error = new Error('Appointment not found');
    error.statusCode = 404;
    throw error;
  }

  const previousMode =
    appointment.consultation_type ||
    (String(appointment.bookingType || '').toLowerCase() === 'online' ? 'online' : 'offline');

  appointment.consultation_type = consultationType;
  appointment.bookingType = String(consultationType).toUpperCase();
  const saved = await appointment.save();

  if (
    previousMode !== consultationType &&
    !['cancelled', 'rejected', 'completed', 'missed'].includes(appointment.status)
  ) {
    saved.populate('slot patient').then((pop) => {
      whatsappService.sendAppointmentConsultationModeChanged(pop || saved, pop?.slot, consultationType)
        .catch((e) => console.log('[Notification Consultation Mode WhatsApp Error]:', e.message));
    }).catch(() => {});
  }

  return saved;
};

exports.updatePaymentStatus = async (id, paymentStatusOrOptions) => {
  const opts =
    typeof paymentStatusOrOptions === 'string'
      ? { paymentStatus: paymentStatusOrOptions }
      : (paymentStatusOrOptions || {});

  const paymentStatus = opts.paymentStatus || opts.payment_status;
  const allowed = ['pending', 'paid', 'failed', 'refunded'];
  if (!allowed.includes(paymentStatus)) {
    const error = new Error(`Payment status must be one of: ${allowed.join(', ')}`);
    error.statusCode = 400;
    throw error;
  }

  const allowedMethods = ['online', 'offline', 'cash', 'upi', 'card'];
  const requestedMethod = opts.paymentMethod
    ? String(opts.paymentMethod).trim().toLowerCase()
    : undefined;
  if (requestedMethod && !allowedMethods.includes(requestedMethod)) {
    const error = new Error(`Payment method must be one of: ${allowedMethods.join(', ')}`);
    error.statusCode = 400;
    throw error;
  }

  const appointment = await Appointment.findById(id);
  if (!appointment) {
    const error = new Error('Appointment not found');
    error.statusCode = 404;
    throw error;
  }

  appointment.payment_status = paymentStatus;
  if (requestedMethod) {
    appointment.paymentMethod = requestedMethod;
  }
  if (opts.paymentNotes !== undefined) {
    appointment.paymentNotes = String(opts.paymentNotes).trim();
  }

  let resolvedAmount = Number(
    appointment.totalAmount ??
      appointment.amount ??
      ((String(appointment.bookingType || appointment.consultation_type || '').toUpperCase() === 'ONLINE')
        ? 500
        : 200)
  );
  if (opts.amount !== undefined && opts.amount !== null && opts.amount !== '') {
    const parsedAmt = Number(opts.amount);
    if (!Number.isFinite(parsedAmt) || parsedAmt < 0) {
      const error = new Error('Amount must be a valid non-negative number');
      error.statusCode = 400;
      throw error;
    }
    resolvedAmount = parsedAmt;
    appointment.totalAmount = parsedAmt;
    appointment.amount = parsedAmt;
  }

  const isOnlineBooking =
    String(appointment.bookingType || appointment.consultation_type || '').toUpperCase() === 'ONLINE';
  const effectiveMethod = requestedMethod || appointment.paymentMethod || 'cash';

  if (paymentStatus === 'paid') {
    appointment.paidAt = appointment.paidAt || new Date();
    if (opts.confirmAppointment && appointment.status === 'pending') {
      appointment.status = 'confirmed';
      if (appointment.slot) {
        await Slot.findByIdAndUpdate(appointment.slot, { available: false }).catch(() => {});
      }
    }

    const existingPayment = await Payment.findOne({ appointment: appointment._id }).sort({ created_at: -1 });
    const manualMeta = {
      ...(existingPayment?.metadata || {}),
      source: 'admin_manual',
      collectedAt: new Date().toISOString(),
      collectedBy: opts.updatedBy ? String(opts.updatedBy) : undefined,
      note: opts.paymentNotes ? String(opts.paymentNotes).trim() : undefined,
    };

    if (existingPayment) {
      const isGatewayCaptured =
        existingPayment.status === 'captured' && Boolean(existingPayment.razorpay_payment_id);
      if (!isGatewayCaptured) {
        existingPayment.status = 'captured';
        existingPayment.payment_method = effectiveMethod;
        existingPayment.amount = resolvedAmount;
        existingPayment.customer_name = existingPayment.customer_name || appointment.patientName;
        existingPayment.customer_email = existingPayment.customer_email || appointment.patientEmail;
        existingPayment.customer_phone = existingPayment.customer_phone || appointment.patientPhone;
        existingPayment.description =
          existingPayment.description ||
          `${isOnlineBooking ? 'Online' : 'Clinic'} Appointment (${effectiveMethod.toUpperCase()})`;
        existingPayment.metadata = manualMeta;
        existingPayment.updated_at = new Date();
        await existingPayment.save();
      }
    } else {
      await Payment.create({
        razorpay_order_id: `manual_${effectiveMethod}_${appointment._id}_${Date.now()}`,
        user: appointment.user || undefined,
        patient: appointment.patient || undefined,
        appointment: appointment._id,
        amount: resolvedAmount,
        currency: 'INR',
        description: `${isOnlineBooking ? 'Online' : 'Clinic'} Appointment (${effectiveMethod.toUpperCase()})`,
        customer_name: appointment.patientName,
        customer_email: appointment.patientEmail,
        customer_phone: appointment.patientPhone,
        status: 'captured',
        payment_method: effectiveMethod,
        metadata: manualMeta,
      });
    }
  } else {
    if (paymentStatus === 'pending' || paymentStatus === 'failed') {
      appointment.paidAt = undefined;
    }

    const mappedPaymentStatus = paymentStatus === 'pending' ? 'pending' : paymentStatus;
    const manualPayments = await Payment.find({
      appointment: appointment._id,
      $or: [
        { 'metadata.source': 'admin_manual' },
        { razorpay_payment_id: { $exists: false } },
        { razorpay_payment_id: null },
      ],
    });
    for (const mp of manualPayments) {
      mp.status = mappedPaymentStatus;
      mp.updated_at = new Date();
      await mp.save();
    }
  }

  await appointment.save();
  return appointment.populate('slot patient');
};

exports.markAppointmentComplete = async (id) => {
  return exports.updateAppointmentStatus(id, 'completed');
};

exports.markAppointmentMissed = async (id) => {
  return exports.updateAppointmentStatus(id, 'missed');
};

exports.countAppointments = async (query = {}) => {
  return Appointment.countDocuments(query);
};

exports.deleteAppointment = async (id) => {
  const appointment = await Appointment.findById(id);
  if (!appointment) {
    const error = new Error('Appointment not found');
    error.statusCode = 404;
    throw error;
  }

  // Release the slot if it exists and no other active appointment uses it
  if (appointment.slot) {
    const otherAppointment = await Appointment.findOne({
      _id: { $ne: appointment._id },
      slot: appointment.slot,
      status: { $in: ['confirmed', 'pending'] },
    });
    if (!otherAppointment) {
      await Slot.findByIdAndUpdate(appointment.slot, { available: true });
    }
  }

  // Preserve medical records and prescriptions by unsetting the appointment reference
  // so unrelated patient records and files are never accidentally deleted or corrupted
  const MedicalRecord = require('../models/MedicalRecord');
  const Prescription = require('../models/Prescription');

  await MedicalRecord.updateMany(
    { appointment: appointment._id },
    { $unset: { appointment: 1 } }
  );

  await Prescription.updateMany(
    { appointment: appointment._id },
    { $unset: { appointment: 1 } }
  );

  await Payment.updateMany(
    { appointment: appointment._id },
    { $unset: { appointment: 1 } }
  );

  // Permanently delete appointment from database
  await Appointment.findByIdAndDelete(id);

  return { success: true, message: 'Appointment deleted successfully' };
};

exports.getAppointmentsByPatient = async (patientId) => {
  return Appointment.find({ patient: patientId }).populate('slot patient');
};

exports.getPricingConfig = async () => {
  const settings = await SiteSettings.findOne().lean().catch(() => null);
  return getEffectivePricingConfig(settings?.appointment_settings?.pricing);
};

async function resolveOrCreateClinicPatient(data = {}) {
  let patientDoc = null;
  const rawPhone = data.phone ? String(data.phone).trim() : '';
  const rawEmail = data.email ? String(data.email).trim().toLowerCase() : '';
  const normalizedInputName = data.name ? String(data.name).trim().toLowerCase() : '';

  if (data.patientId) {
    const isObjectId = /^[0-9a-fA-F]{24}$/.test(data.patientId);
    patientDoc = await Patient.findOne({
      $or: [
        ...(isObjectId ? [{ _id: data.patientId }] : []),
        { patientId: data.patientId },
      ],
    });
  }

  if (!patientDoc && rawPhone) {
    const phoneMatches = await Patient.find({ phone: rawPhone, active: { $ne: false } }).sort({ created_at: 1 });
    if (phoneMatches.length > 0) {
      if (normalizedInputName) {
        patientDoc =
          phoneMatches.find((p) => String(p.name || '').trim().toLowerCase() === normalizedInputName) ||
          null;
      } else {
        patientDoc = phoneMatches[0];
      }
    }
  }

  if (!patientDoc && rawEmail) {
    const emailMatches = await Patient.find({ email: rawEmail, active: { $ne: false } }).sort({ created_at: 1 });
    if (emailMatches.length > 0) {
      if (normalizedInputName) {
        patientDoc =
          emailMatches.find((p) => String(p.name || '').trim().toLowerCase() === normalizedInputName) ||
          null;
      } else {
        patientDoc = emailMatches[0];
      }
    }
  }

  let isNewPatient = false;
  if (!patientDoc) {
    const clinicCode = '01';
    const newPatientId = await patientService.generatePatientId(clinicCode);
    const rawGender = data.gender ? String(data.gender).trim().toUpperCase() : '';
    const genderVal =
      rawGender === 'M' || rawGender === 'MALE'
        ? 'M'
        : rawGender === 'F' || rawGender === 'FEMALE'
        ? 'F'
        : data.gender || '';

    patientDoc = await Patient.create({
      patientId: newPatientId,
      name: data.name ? String(data.name).trim() : 'Patient',
      email: rawEmail,
      phone: rawPhone,
      age: data.age !== undefined && data.age !== null && String(data.age).trim() !== '' ? Number(data.age) : undefined,
      gender: genderVal,
      clinic_code: clinicCode,
      whatsappOptIn: Boolean(data.whatsappOptIn),
      whatsappOptInAt: data.whatsappOptIn ? new Date() : undefined,
      address: {
        street: data.address ? String(data.address).trim() : '',
        city: data.city ? String(data.city).trim() : '',
        postal_code: data.pincode ? String(data.pincode).trim() : '',
        country: 'India',
      },
    });
    isNewPatient = true;
  } else {
    let updated = false;
    if (data.whatsappOptIn && !patientDoc.whatsappOptIn) {
      patientDoc.whatsappOptIn = true;
      patientDoc.whatsappOptOut = false;
      patientDoc.whatsappOptInAt = new Date();
      updated = true;
    }
    if ((patientDoc.age === undefined || patientDoc.age === null) && data.age) {
      patientDoc.age = Number(data.age);
      updated = true;
    }
    if (!patientDoc.gender && data.gender) {
      const rawGender = String(data.gender).trim().toUpperCase();
      patientDoc.gender =
        rawGender === 'M' || rawGender === 'MALE'
          ? 'M'
          : rawGender === 'F' || rawGender === 'FEMALE'
          ? 'F'
          : data.gender;
      updated = true;
    }
    if (!patientDoc.email && rawEmail) {
      patientDoc.email = rawEmail;
      updated = true;
    }
    if ((!patientDoc.address?.street || !patientDoc.address?.city) && (data.address || data.city)) {
      patientDoc.address = {
        street: data.address ? String(data.address).trim() : (patientDoc.address?.street || ''),
        city: data.city ? String(data.city).trim() : (patientDoc.address?.city || ''),
        postal_code: data.pincode ? String(data.pincode).trim() : (patientDoc.address?.postal_code || ''),
        country: 'India',
      };
      updated = true;
    }
    if (updated) {
      await patientDoc.save().catch((err) => console.warn('[Patient update non-fatal]:', err.message));
    }
  }

  return { patientDoc, isNewPatient };
}

exports.listAppointmentsPaginated = async (filters = {}) => {
  const andConditions = [];

  if (filters.status) {
    andConditions.push({ status: filters.status });
  }
  if (filters.consultation_type) {
    andConditions.push({
      $or: [
        { consultation_type: String(filters.consultation_type).toLowerCase() },
        { bookingType: String(filters.consultation_type).toUpperCase() },
      ],
    });
  }
  if (filters.bookingType) {
    andConditions.push({ bookingType: { $regex: new RegExp(`^${filters.bookingType}$`, 'i') } });
  }
  if (filters.planType) {
    if (filters.planType === 'FIFTEEN_DAYS') {
      andConditions.push({ planType: { $in: ['FIFTEEN_DAYS', 'SEVEN_DAYS'] } });
    } else {
      andConditions.push({ planType: filters.planType });
    }
  }
  if (filters.payment_status) {
    andConditions.push({ payment_status: filters.payment_status });
  }

  if (filters.startDate || filters.endDate) {
    const dateQuery = {};
    if (filters.startDate) {
      const start = new Date(filters.startDate);
      start.setHours(0, 0, 0, 0);
      dateQuery.$gte = start;
    }
    if (filters.endDate) {
      const end = new Date(filters.endDate);
      end.setHours(23, 59, 59, 999);
      dateQuery.$lte = end;
    }
    andConditions.push({
      $or: [{ appointmentDate: dateQuery }, { createdAt: dateQuery }],
    });
  }

  if (filters.search && String(filters.search).trim()) {
    const term = String(filters.search).trim();
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const searchOr = [
      { patientName: { $regex: escaped, $options: 'i' } },
      { patientPhone: { $regex: escaped, $options: 'i' } },
      { patientEmail: { $regex: escaped, $options: 'i' } },
      { customerId: { $regex: escaped, $options: 'i' } },
      { concern: { $regex: escaped, $options: 'i' } },
    ];
    if (/^[0-9a-fA-F]{24}$/.test(term)) {
      searchOr.push({ _id: term });
    }
    andConditions.push({ $or: searchOr });
  }

  const query = andConditions.length > 0 ? { $and: andConditions } : {};
  const page = Math.max(1, parseInt(filters.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(filters.limit, 10) || 10));
  const skip = (page - 1) * limit;

  const [appointments, total] = await Promise.all([
    Appointment.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).populate('user slot patient'),
    Appointment.countDocuments(query),
  ]);

  return {
    data: appointments,
    pagination: {
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
    },
  };
};

exports.createWalkinCheckin = async (data = {}) => {
  const name = data.name ? String(data.name).trim() : '';
  const phone = data.phone ? String(data.phone).trim() : '';

  if (!name) {
    const err = new Error('Patient name is required');
    err.statusCode = 400;
    throw err;
  }
  if (!phone) {
    const err = new Error('Mobile number is required');
    err.statusCode = 400;
    throw err;
  }

  const { patientDoc, isNewPatient } = await resolveOrCreateClinicPatient({
    patientId: data.patientId,
    name,
    phone,
    email: data.email,
    age: data.age,
    gender: data.gender,
    address: data.address,
    city: data.city,
    pincode: data.pincode,
    whatsappOptIn: data.whatsappOptIn,
  });

  const pricing = await exports.getPricingConfig().catch(() => ({ offlineAmount: 200 }));
  const defaultFee = Number(pricing?.offlineAmount ?? 200);
  const feeAmount =
    data.amount !== undefined && data.amount !== null && String(data.amount).trim() !== '' && Number.isFinite(Number(data.amount))
      ? Number(data.amount)
      : defaultFee;

  const source = data.source === 'walkin_admin' ? 'walkin_admin' : 'qr_checkin';
  const rawMethod = String(data.paymentMethod || 'cash').trim().toLowerCase();
  const paymentMethod = ['cash', 'upi', 'card', 'offline', 'online'].includes(rawMethod) ? rawMethod : 'cash';
  const hasWhatsappOptIn = Boolean(data.whatsappOptIn);

  if (hasWhatsappOptIn && phone) {
    await whatsappService.recordWhatsAppConsent({
      phone,
      optIn: true,
      source,
    }).catch((err) => console.warn('[WhatsApp walkin consent record non-fatal]:', err.message));
  }

  const now = new Date();
  const aptDate = data.appointmentDate ? new Date(data.appointmentDate) : now;
  const aptTime =
    data.appointmentTime && String(data.appointmentTime).trim()
      ? String(data.appointmentTime).trim()
      : now.toLocaleTimeString('en-IN', {
          timeZone: 'Asia/Kolkata',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        });

  const finalConcern =
    data.concern && String(data.concern).trim()
      ? String(data.concern).trim()
      : 'Clinic Visit';
  const customConcern = data.customConcern ? String(data.customConcern).trim() : '';
  const finalReason =
    finalConcern === 'Other' && customConcern ? `Other: ${customConcern}` : finalConcern;

  const appointment = await Appointment.create({
    patient: patientDoc._id,
    patientName: patientDoc.name || name,
    patientEmail: patientDoc.email || (data.email ? String(data.email).trim() : undefined),
    patientPhone: patientDoc.phone || phone,
    source,
    status: source === 'walkin_admin' ? 'confirmed' : 'pending',
    payment_status: 'pending',
    paymentMethod,
    bookingType: 'OFFLINE',
    consultation_type: 'offline',
    planType: null,
    planDuration: null,
    baseAmount: feeAmount,
    deliveryCharge: 0,
    totalAmount: feeAmount,
    amount: feeAmount,
    concern: finalConcern,
    customConcern,
    reason: finalReason,
    address: data.address ? String(data.address).trim() : (patientDoc.address?.street || undefined),
    city: data.city ? String(data.city).trim() : (patientDoc.address?.city || undefined),
    pincode: data.pincode ? String(data.pincode).trim() : (patientDoc.address?.postal_code || undefined),
    age: data.age !== undefined && data.age !== null && String(data.age).trim() !== '' ? Number(data.age) : patientDoc.age,
    appointmentDate: aptDate,
    appointmentTime: aptTime,
    customerId: patientDoc.patientId,
    whatsappOptIn: hasWhatsappOptIn,
    whatsappOptInAt: hasWhatsappOptIn ? new Date() : undefined,
    notes:
      data.notes ||
      `${source === 'qr_checkin' ? 'Clinic QR Self Check-in' : 'Clinic Walk-in Booking'} | Patient ID: ${patientDoc.patientId}`,
  });

  let finalAppointment = appointment;
  if (source === 'walkin_admin' && data.paymentStatus === 'paid') {
    finalAppointment = await exports.updatePaymentStatus(appointment._id, {
      paymentStatus: 'paid',
      paymentMethod,
      amount: feeAmount,
      paymentNotes: data.paymentNotes || 'Collected at clinic walk-in',
      confirmAppointment: true,
      updatedBy: data.updatedBy,
    });
  } else {
    finalAppointment = await appointment.populate('slot patient');
  }

  let whatsappStatus = null;
  if ((isNewPatient || (source === 'qr_checkin' && hasWhatsappOptIn)) && patientDoc?.phone && patientDoc?.patientId) {
    try {
      const waRes = await whatsappService.sendPatientRegistrationId(patientDoc, {
        explicitOptIn: hasWhatsappOptIn,
        timeoutMs: 4000,
      });
      whatsappStatus = {
        sent: Boolean(waRes?.sent),
        skipped: Boolean(waRes?.skipped),
        reason: waRes?.reason || null,
        errorCode: waRes?.errorCode || null,
        errorMessage: waRes?.errorMessage || null,
      };
    } catch (err) {
      console.warn('[WhatsApp patient registration non-fatal]:', err.message);
      whatsappStatus = { sent: false, skipped: false, reason: 'dispatch_error', errorMessage: err.message };
    }
  }

  return {
    appointment: finalAppointment,
    patient: patientDoc,
    isNewPatient,
    whatsappStatus,
  };
};

