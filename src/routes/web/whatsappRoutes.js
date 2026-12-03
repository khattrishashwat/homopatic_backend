const express = require('express');
const whatsappWebhookController = require('../../controllers/web/whatsappWebhookController');

const router = express.Router();

router.get('/webhook', whatsappWebhookController.verifyWebhook);
router.post('/webhook', whatsappWebhookController.handleWebhook);

module.exports = router;
