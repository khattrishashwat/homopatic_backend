const paymentService = require('../../services/paymentService');

exports.createOrder = async (req, res, next) => {
  try {
    const orderData = {
      amount: req.body.amount,
      appointmentId: req.body.appointmentId,
      patientId: req.body.patientId,
      userId: req.user?._id,
      description: req.body.description,
      customerName: req.body.customerName || req.user?.name,
      customerEmail: req.body.customerEmail || req.user?.email,
      customerPhone: req.body.customerPhone || req.user?.phone,
    };

    const order = await paymentService.createOrder(orderData);
    res.status(201).json({ success: true, data: order });
  } catch (error) {
    next(error);
  }
};

exports.verifyPayment = async (req, res, next) => {
  try {
    const payment = await paymentService.verifyPayment(req.body);
    res.json({ success: true, data: payment });
  } catch (error) {
    next(error);
  }
};

exports.handleWebhook = async (req, res, next) => {
  try {
    const signature = req.headers['x-razorpay-signature'];
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body.toString('utf8')
      : (req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body));

    if (!paymentService.verifyWebhookSignature(rawBody, signature)) {
      return res.status(400).json({ success: false, message: 'Invalid webhook signature' });
    }

    const event = JSON.parse(rawBody);
    const result = await paymentService.processWebhookEvent(event, signature);

    return res.status(200).json({ success: true, message: 'Webhook processed', result });
  } catch (error) {
    console.error('[paymentController.handleWebhook error]:', error.message);
    res.status(200).json({ success: false, message: error.message });
  }
};

exports.getPaymentDetails = async (req, res, next) => {
  try {
    const payment = await paymentService.getPaymentDetails(req.params.id);
    res.json({ success: true, data: payment });
  } catch (error) {
    next(error);
  }
};

exports.refundPayment = async (req, res, next) => {
  try {
    const result = await paymentService.refundPayment(
      req.params.paymentId || req.params.id,
      req.body.reason
    );
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

exports.getPaymentHistory = async (req, res, next) => {
  try {
    const payments = await paymentService.getPaymentHistory(req.user?._id, req.query);
    res.json({ success: true, data: payments.data, pagination: payments.pagination });
  } catch (error) {
    next(error);
  }
};
