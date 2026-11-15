const express = require('express');
const router = express.Router();
const authMiddleware = require('../../middlewares/authMiddleware');
const paymentController = require('../../controllers/user/paymentController');

// Webhook endpoint (Raw body preserved)
router.post('/webhook', express.raw({ type: 'application/json' }), paymentController.handleWebhook);

// Payment verification (Signature verified, allows guest & authenticated users)
router.post('/verify', paymentController.verifyPayment);

// Order creation (Optional auth for guests and logged-in patients)
router.post('/create-order', authMiddleware.optionalAuth, paymentController.createOrder);

// Payment history (Requires authentication)
router.get('/history', authMiddleware.requireAuth, paymentController.getPaymentHistory);

// Payment details
router.get('/:id', authMiddleware.optionalAuth, paymentController.getPaymentDetails);

module.exports = router;
