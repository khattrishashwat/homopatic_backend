const express = require('express');
const router = express.Router();
const authMiddleware = require('../../middlewares/authMiddleware');
const orderController = require('../../modules/orders/order.controller');

router.post('/', orderController.createOrder);
router.post('/verify-payment', orderController.verifyOrderPayment);
router.post('/retry-payment', orderController.retryPayment);
router.post('/:id/retry-payment', orderController.retryPayment);
router.get('/track/:orderNumber', orderController.trackOrder);

router.use(authMiddleware.requireAuth);
router.get('/', orderController.listOrders);
router.get('/:id', orderController.getOrderById);

module.exports = router;
