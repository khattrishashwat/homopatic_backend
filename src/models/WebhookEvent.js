const mongoose = require('mongoose');

const WebhookEventSchema = new mongoose.Schema({
  event_id: { type: String, required: true, unique: true, index: true },
  event_type: { type: String, required: true, index: true },
  entity_id: { type: String, index: true },
  status: {
    type: String,
    enum: ['processing', 'processed', 'ignored', 'failed'],
    default: 'processed',
  },
  message: { type: String },
  payload: { type: mongoose.Schema.Types.Mixed },
  created_at: { type: Date, default: Date.now, expires: '30d' },
});

module.exports = mongoose.model('WebhookEvent', WebhookEventSchema);
