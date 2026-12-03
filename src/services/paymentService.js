const Payment = require('../models/Payment');
const Order = require('../models/Order');
const Appointment = require('../models/Appointment');
const Slot = require('../models/Slot');
const WebhookEvent = require('../models/WebhookEvent');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const emailService = require('./emailService');
const couponService = require('./couponService');

const getRazorpayKeyId = () => (process.env.RAZORPAY_KEY_ID || '').trim();
const getRazorpayKeySecret = () => (process.env.RAZORPAY_KEY_SECRET || '').trim();
const getRazorpayWebhookSecret = () => (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();

const hasRealRazorpay = () => {
  const keyId = getRazorpayKeyId();
  const keySecret = getRazorpayKeySecret();
  return Boolean(
    keyId &&
    keySecret &&
    !keyId.includes('your_') &&
    !keySecret.includes('your_')
  );
};

const getRazorpayInstance = () => {
  if (hasRealRazorpay()) {
    return new Razorpay({
      key_id: getRazorpayKeyId(),
      key_secret: getRazorpayKeySecret(),
    });
  }
  return null;
};

exports.getRazorpayInstance = getRazorpayInstance;

exports.createOrder = async (data) => {
  try {
    const amountInPaise = Math.round(Number(data.amount) * 100);
    const rawReceipt = data.receipt || (data.orderId ? `ord_${String(data.orderId).slice(-10)}_${Date.now().toString().slice(-4)}` : `apt_${Date.now().toString().slice(-8)}`);
    const receiptId = String(rawReceipt).slice(0, 40);

    const options = {
      amount: amountInPaise,
      currency: 'INR',
      receipt: receiptId,
      notes: {
        ...(data.appointmentId ? { appointment_id: String(data.appointmentId) } : {}),
        ...(data.orderId ? { order_id: String(data.orderId) } : {}),
        ...(data.userId ? { user_id: String(data.userId) } : {}),
      },
    };

    let orderId;
    const rzp = getRazorpayInstance();
    if (rzp) {
      const razorpayOrder = await rzp.orders.create(options);
      orderId = razorpayOrder.id;
    } else {
      orderId = `order_mock_${Date.now()}_${Math.random().toString(36).slice(-4)}`;
      console.log('[PaymentService] Created dev mock Razorpay order:', orderId);
    }

    // Save payment record to DB
    const payment = await Payment.create({
      razorpay_order_id: orderId,
      user: data.userId || undefined,
      patient: data.patientId || undefined,
      appointment: data.appointmentId || undefined,
      order: data.orderId || undefined,
      amount: data.amount,
      currency: 'INR',
      description: data.description || (data.orderId ? 'Product Order Payment' : 'Appointment Payment'),
      customer_name: data.customerName,
      customer_email: data.customerEmail,
      customer_phone: data.customerPhone,
      status: 'created',
    });

    return {
      orderId,
      amount: data.amount,
      currency: 'INR',
      key: getRazorpayKeyId() || 'rzp_test_placeholder',
      paymentId: payment._id,
    };
  } catch (error) {
    const err = new Error(`Failed to create Razorpay order: ${error.message}`);
    err.statusCode = 500;
    throw err;
  }
};

/**
 * Validates Razorpay Payment Signature using timing-safe comparison
 */
exports.verifyPayment = async (data) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, appointmentId, orderId } = data;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      const error = new Error('Missing payment verification parameters (order ID, payment ID, or signature)');
      error.statusCode = 400;
      throw error;
    }

    if (hasRealRazorpay()) {
      const expectedSignature = crypto
        .createHmac('sha256', getRazorpayKeySecret())
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');

      const expectedBuf = Buffer.from(expectedSignature, 'utf8');
      const signatureBuf = Buffer.from(String(razorpay_signature), 'utf8');

      if (expectedBuf.length !== signatureBuf.length || !crypto.timingSafeEqual(expectedBuf, signatureBuf)) {
        const error = new Error('Invalid payment signature');
        error.statusCode = 400;
        throw error;
      }
    }

    let paymentMethod = 'online';
    const rzp = getRazorpayInstance();
    if (rzp) {
      try {
        const paymentDetails = await rzp.payments.fetch(razorpay_payment_id);
        
        // Verify payment belongs to expected Razorpay order
        if (paymentDetails.order_id && paymentDetails.order_id !== razorpay_order_id) {
          const err = new Error('Payment does not belong to the expected Razorpay order');
          err.statusCode = 400;
          throw err;
        }

        // Verify currency
        if (paymentDetails.currency && paymentDetails.currency !== 'INR') {
          const err = new Error(`Invalid payment currency: expected INR but received ${paymentDetails.currency}`);
          err.statusCode = 400;
          throw err;
        }

        // Verify amount if provided
        if (data.amount !== undefined) {
          const expectedPaise = Math.round(Number(data.amount) * 100);
          if (paymentDetails.amount && paymentDetails.amount !== expectedPaise) {
            const err = new Error(`Payment amount mismatch: expected ${expectedPaise} paise but received ${paymentDetails.amount} paise`);
            err.statusCode = 400;
            throw err;
          }
        }

        // Verify payment status is captured or authorized
        if (paymentDetails.status && !['captured', 'authorized'].includes(paymentDetails.status)) {
          const err = new Error(`Payment is not successful on gateway (status: ${paymentDetails.status})`);
          err.statusCode = 400;
          throw err;
        }

        if (paymentDetails?.method) {
          paymentMethod = paymentDetails.method;
        }
      } catch (e) {
        if (e.statusCode) throw e;
        console.log('[PaymentService] Note: Gateway inspection error:', e.message);
      }
    }

    // Update or create payment record in DB (strictly linking to this razorpay_order_id)
    let payment = await Payment.findOne({ razorpay_order_id });
    if (!payment && appointmentId) {
      payment = await Payment.findOne({ appointment: appointmentId, razorpay_order_id });
    }
    if (!payment && orderId) {
      payment = await Payment.findOne({ order: orderId, razorpay_order_id });
    }

    if (payment) {
      payment.razorpay_payment_id = razorpay_payment_id;
      payment.razorpay_signature = razorpay_signature;
      payment.status = 'captured';
      payment.payment_method = paymentMethod;
      if (orderId && !payment.order) payment.order = orderId;
      if (appointmentId && !payment.appointment) payment.appointment = appointmentId;
      payment.updated_at = new Date();
      await payment.save();
    } else {
      payment = await Payment.create({
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
        appointment: appointmentId,
        order: orderId,
        amount: data.amount || 0,
        currency: 'INR',
        status: 'captured',
        payment_method: paymentMethod,
      });
    }

    return payment;
  } catch (error) {
    if (!error.statusCode) error.statusCode = 400;
    throw error;
  }
};

/**
 * Validates Razorpay Webhook Signature using timing-safe buffer comparison
 */
exports.verifyWebhookSignature = (rawBody, signature) => {
  const secret = getRazorpayWebhookSecret();
  if (!secret) {
    console.warn('[PaymentService] RAZORPAY_WEBHOOK_SECRET is not configured on the server.');
    return false;
  }

  if (!rawBody || !signature) {
    return false;
  }

  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedSignature, 'utf8');
  const signatureBuf = Buffer.from(String(signature), 'utf8');

  if (expectedBuf.length !== signatureBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, signatureBuf);
};

/**
 * Handles incoming Razorpay Webhook events asynchronously & idempotently
 */
exports.processWebhookEvent = async (event, rawSignature = '') => {
  const eventId = event.id;
  const eventType = event.event;

  // 1. Idempotency Check
  if (eventId) {
    const existing = await WebhookEvent.findOne({ event_id: eventId });
    if (existing && existing.status === 'processed') {
      console.log(`[Webhook] Duplicate event ${eventId} (${eventType}) ignored.`);
      return { status: 'ignored', reason: 'already_processed' };
    }
  }

  console.log(`[Webhook] Processing event: ${eventType} (ID: ${eventId})`);

  let handledResult = { status: 'processed', eventType };

  try {
    switch (eventType) {
      case 'payment.captured':
      case 'order.paid': {
        const paymentEntity = event.payload?.payment?.entity;
        const orderEntity = event.payload?.order?.entity;

        const razorpayOrderId = paymentEntity?.order_id || orderEntity?.id;
        const razorpayPaymentId = paymentEntity?.id;
        const amountInPaise = paymentEntity?.amount || orderEntity?.amount;
        const currency = paymentEntity?.currency || orderEntity?.currency || 'INR';
        const paymentMethod = paymentEntity?.method || 'online';
        const notes = paymentEntity?.notes || orderEntity?.notes || {};

        if (!razorpayOrderId && !razorpayPaymentId) {
          console.warn('[Webhook] Missing order/payment identifier in payload.');
          break;
        }

        // Validate currency
        if (currency !== 'INR') {
          console.error(`[Webhook] Invalid currency: ${currency}`);
          break;
        }

        // A. Match and Confirm Appointment Booking
        let appointment = null;
        if (razorpayOrderId) {
          appointment = await Appointment.findOne({ razorpayOrderId }).populate('slot');
        }
        if (!appointment && notes.appointment_id) {
          appointment = await Appointment.findById(notes.appointment_id).populate('slot');
        }

        if (appointment) {
          const expectedPaise = Math.round(Number(appointment.totalAmount || appointment.amount) * 100);
          if (amountInPaise && amountInPaise < expectedPaise) {
            console.error(`[Webhook] Security Alert: Appointment amount mismatch! Expected ${expectedPaise}, got ${amountInPaise}`);
          } else {
            const wasConfirmed = appointment.status === 'confirmed' && appointment.payment_status === 'paid';
            if (!wasConfirmed) {
              appointment.payment_status = 'paid';
              appointment.status = 'confirmed';
              if (razorpayOrderId) appointment.razorpayOrderId = razorpayOrderId;
              if (razorpayPaymentId) appointment.razorpayPaymentId = razorpayPaymentId;
              if (rawSignature) appointment.razorpaySignature = rawSignature;
              await appointment.save();

              // Ensure slot is locked
              if (appointment.slot) {
                const slotId = appointment.slot._id || appointment.slot;
                await Slot.findByIdAndUpdate(slotId, { available: false });
              }

              // Send notifications
              try {
                const { sendBookingNotifications } = require('./appointmentService');
                if (typeof sendBookingNotifications === 'function') {
                  sendBookingNotifications(appointment, appointment.slot);
                }
              } catch (notifErr) {
                console.error('[Webhook] Appointment notification error:', notifErr.message);
              }
              console.log(`[Webhook] Appointment ${appointment._id} successfully confirmed via webhook.`);
            }
          }
        }

        // B. Match and Confirm Product Order
        let order = null;
        if (razorpayOrderId) {
          order = await Order.findOne({ razorpay_order_id: razorpayOrderId });
        }
        if (!order && notes.order_id) {
          order = await Order.findById(notes.order_id);
        }

        if (order) {
          const expectedPaise = Math.round(Number(order.total) * 100);
          if (amountInPaise && amountInPaise < expectedPaise) {
            console.error(`[Webhook] Security Alert: Order amount mismatch! Expected ${expectedPaise}, got ${amountInPaise}`);
          } else {
            const wasCompleted = order.payment_status === 'completed' && ['processing', 'shipped', 'dispatched', 'delivered'].includes(order.order_status);
            if (!wasCompleted) {
              order.payment_status = 'completed';
              order.order_status = 'processing'; // Update business status to processing
              if (razorpayOrderId) order.razorpay_order_id = razorpayOrderId;
              if (razorpayPaymentId) order.razorpay_payment_id = razorpayPaymentId;
              if (rawSignature) order.razorpay_signature = rawSignature;
              await order.save();

              // Record coupon usage
              if (order.coupon_code) {
                try {
                  await couponService.recordCouponUsage({
                    couponId: order.coupon,
                    couponCode: order.coupon_code,
                    orderId: order._id,
                    customerEmail: order.customer_email,
                    customerMobile: order.customer_phone,
                    discountAmount: order.discount,
                  });
                } catch (cErr) {
                  console.error('[Webhook] Coupon usage error:', cErr.message);
                }
              }

              // Send order emails
              Order.findById(order._id)
                .populate('items.product payment user coupon')
                .then((pop) => emailService.sendOrderEmails(pop || order))
                .catch((e) => console.error('[Webhook] Order email dispatch error:', e.message));

              // Send customer-only WhatsApp order/payment confirmation (atomic deduplication)
              try {
                const { notifyOrderPaymentCompleted } = require('../modules/orders/order.service');
                if (typeof notifyOrderPaymentCompleted === 'function') {
                  notifyOrderPaymentCompleted(order._id).catch(() => {});
                }
              } catch (waErr) {
                console.error('[Webhook] Order WhatsApp notification error:', waErr.message);
              }

              console.log(`[Webhook] Order ${order.order_number} successfully marked as completed/processing via webhook.`);
            }
          }
        }

        // C. Update / Create Payment document
        let payment = null;
        if (razorpayOrderId) {
          payment = await Payment.findOne({ razorpay_order_id: razorpayOrderId });
        }
        if (!payment && razorpayPaymentId) {
          payment = await Payment.findOne({ razorpay_payment_id: razorpayPaymentId });
        }

        if (payment) {
          payment.status = 'captured';
          if (razorpayPaymentId) payment.razorpay_payment_id = razorpayPaymentId;
          payment.payment_method = paymentMethod;
          if (order && !payment.order) payment.order = order._id;
          if (appointment && !payment.appointment) payment.appointment = appointment._id;
          payment.updated_at = new Date();
          await payment.save();
        } else if (razorpayOrderId) {
          payment = await Payment.create({
            razorpay_order_id: razorpayOrderId,
            razorpay_payment_id: razorpayPaymentId,
            appointment: appointment?._id,
            order: order?._id,
            amount: (amountInPaise || 0) / 100,
            currency: 'INR',
            status: 'captured',
            payment_method: paymentMethod,
          });
        }
        break;
      }

      case 'payment.failed': {
        const paymentEntity = event.payload?.payment?.entity;
        const razorpayOrderId = paymentEntity?.order_id;
        const razorpayPaymentId = paymentEntity?.id;
        const errorDesc = paymentEntity?.error_description || 'Payment failed';
        const notes = paymentEntity?.notes || {};

        // Find Appointment
        let appointment = null;
        if (razorpayOrderId) appointment = await Appointment.findOne({ razorpayOrderId });
        if (!appointment && notes.appointment_id) appointment = await Appointment.findById(notes.appointment_id);

        if (appointment) {
          // Rule: Never downgrade an already confirmed/paid appointment
          if (appointment.payment_status !== 'paid' && appointment.status !== 'confirmed') {
            appointment.payment_status = 'failed';
            await appointment.save();
            console.log(`[Webhook] Appointment ${appointment._id} marked payment_status: failed.`);
          } else {
            console.log(`[Webhook] Ignored payment.failed for already confirmed appointment ${appointment._id}.`);
          }
        }

        // Find Order
        let order = null;
        if (razorpayOrderId) order = await Order.findOne({ razorpay_order_id: razorpayOrderId });
        if (!order && notes.order_id) order = await Order.findById(notes.order_id);

        if (order) {
          // Rule: Never downgrade an already completed order
          if (order.payment_status !== 'completed' && order.order_status !== 'processing') {
            order.payment_status = 'failed';
            await order.save();
            console.log(`[Webhook] Order ${order.order_number} marked payment_status: failed.`);
          } else {
            console.log(`[Webhook] Ignored payment.failed for already completed order ${order.order_number}.`);
          }
        }

        // Update Payment
        let payment = null;
        if (razorpayOrderId) payment = await Payment.findOne({ razorpay_order_id: razorpayOrderId });
        if (!payment && razorpayPaymentId) payment = await Payment.findOne({ razorpay_payment_id: razorpayPaymentId });

        if (payment && payment.status !== 'captured') {
          payment.status = 'failed';
          payment.error_message = errorDesc;
          payment.updated_at = new Date();
          await payment.save();
        }
        break;
      }

      case 'refund.processed': {
        const refundEntity = event.payload?.refund?.entity;
        const refundPaymentId = refundEntity?.payment_id;

        if (refundPaymentId) {
          const payment = await Payment.findOne({ razorpay_payment_id: refundPaymentId });
          if (payment) {
            payment.status = 'refunded';
            payment.updated_at = new Date();
            await payment.save();

            if (payment.order) {
              await Order.findByIdAndUpdate(payment.order, {
                order_status: 'refunded',
                payment_status: 'refunded',
                updated_at: new Date(),
              });
            }
            if (payment.appointment) {
              await Appointment.findByIdAndUpdate(payment.appointment, {
                status: 'cancelled',
                payment_status: 'failed',
                updated_at: new Date(),
              });
              try {
                const { notifyAppointmentCancelled } = require('./appointmentService');
                if (typeof notifyAppointmentCancelled === 'function') {
                  notifyAppointmentCancelled(payment.appointment, { isPaidOverride: true }).catch(() => {});
                }
              } catch (waErr) {
                console.error('[Webhook] Refund appointment WhatsApp error:', waErr.message);
              }
            }
          }
        }
        break;
      }

      default:
        console.log(`[Webhook] Unhandled event type: ${eventType}`);
        handledResult.status = 'ignored';
        break;
    }

    // Save event to WebhookEvent collection for idempotency
    if (eventId) {
      await WebhookEvent.findOneAndUpdate(
        { event_id: eventId },
        {
          $set: {
            event_id: eventId,
            event_type: eventType,
            status: handledResult.status,
            payload: event,
          },
        },
        { upsert: true, new: true }
      );
    }

    return handledResult;
  } catch (error) {
    console.error(`[Webhook] Error processing event ${eventId}:`, error.message);
    if (eventId) {
      await WebhookEvent.findOneAndUpdate(
        { event_id: eventId },
        {
          $set: {
            event_id: eventId,
            event_type: eventType,
            status: 'failed',
            message: error.message,
            payload: event,
          },
        },
        { upsert: true }
      ).catch(() => {});
    }
    throw error;
  }
};

/**
 * Reconciles pending payments by inspecting Razorpay API state (runs via scheduler)
 */
exports.reconcilePendingPayments = async (batchLimit = 20) => {
  const rzp = getRazorpayInstance();
  if (!rzp) {
    return { reconciled: 0, checked: 0, reason: 'Razorpay instance not available in test/dev mode' };
  }

  const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Find payments created between 10m and 24h ago that are still pending/created
  const pendingPayments = await Payment.find({
    status: { $in: ['created', 'pending'] },
    created_at: { $gte: twentyFourHoursAgo, $lte: tenMinutesAgo },
  }).limit(batchLimit);

  let reconciledCount = 0;

  for (const payment of pendingPayments) {
    try {
      if (!payment.razorpay_order_id) continue;

      // Fetch payments for this Razorpay order from gateway
      const orderPayments = await rzp.orders.fetchPayments(payment.razorpay_order_id);
      if (!orderPayments || !orderPayments.items || orderPayments.items.length === 0) continue;

      const successfulAttempt = orderPayments.items.find((p) => p.status === 'captured');
      if (successfulAttempt) {
        console.log(`[Reconciliation] Found captured payment ${successfulAttempt.id} for pending order ${payment.razorpay_order_id}`);

        // Process through standard verification logic
        await exports.processWebhookEvent({
          id: `recon_${Date.now()}_${successfulAttempt.id}`,
          event: 'payment.captured',
          payload: {
            payment: {
              entity: successfulAttempt,
            },
          },
        });

        reconciledCount++;
      }
    } catch (err) {
      console.error(`[Reconciliation] Error checking payment ${payment._id}:`, err.message);
    }
  }

  return { reconciled: reconciledCount, checked: pendingPayments.length };
};

exports.getPaymentDetails = async (paymentId) => {
  const payment = await Payment.findById(paymentId).populate('appointment patient order');
  if (!payment) {
    const error = new Error('Payment not found');
    error.statusCode = 404;
    throw error;
  }
  return payment;
};

exports.refundPayment = async (paymentId, reason) => {
  try {
    const payment = await Payment.findById(paymentId);
    if (!payment || !payment.razorpay_payment_id) {
      const error = new Error('Payment record not found or not refundable');
      error.statusCode = 404;
      throw error;
    }

    let refund = { id: `refund_mock_${Date.now()}` };
    const rzp = getRazorpayInstance();
    if (rzp) {
      refund = await rzp.payments.refund(payment.razorpay_payment_id, {
        notes: { reason },
      });
    }

    payment.status = 'refunded';
    payment.updated_at = new Date();
    await payment.save();

    if (payment.order) {
      await Order.findByIdAndUpdate(payment.order, {
        order_status: 'refunded',
        payment_status: 'refunded',
        updated_at: new Date(),
      });
    }
    if (payment.appointment) {
      await Appointment.findByIdAndUpdate(payment.appointment, {
        status: 'cancelled',
        payment_status: 'failed',
        updated_at: new Date(),
      });
      try {
        const { notifyAppointmentCancelled } = require('./appointmentService');
        if (typeof notifyAppointmentCancelled === 'function') {
          notifyAppointmentCancelled(payment.appointment, { isPaidOverride: true }).catch(() => {});
        }
      } catch (waErr) {
        console.error('[Refund] Appointment WhatsApp error:', waErr.message);
      }
    }

    return { refund, payment };
  } catch (error) {
    const err = new Error(`Refund failed: ${error.message}`);
    err.statusCode = 500;
    throw err;
  }
};

exports.getPaymentHistory = async (userId, filters = {}) => {
  const query = {};
  if (userId) query.user = userId;
  if (filters.patientId) query.patient = filters.patientId;

  // Handle pending filter to include both 'pending' and 'created'
  if (filters.status) {
    if (filters.status === 'pending') {
      query.status = { $in: ['pending', 'created'] };
    } else {
      query.status = filters.status;
    }
  }

  if (filters.payment_method) query.payment_method = filters.payment_method;

  const page = parseInt(filters.page, 10) || 1;
  const limit = parseInt(filters.limit, 10) || 50;
  const skip = (page - 1) * limit;

  const payments = await Payment.find(query)
    .sort({ created_at: -1 })
    .skip(skip)
    .limit(limit)
    .populate('appointment patient order'); // Populates order as well

  const total = await Payment.countDocuments(query);

  return {
    data: payments,
    pagination: {
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
    },
  };
};
