const mongoose = require('mongoose');

const WhatsAppLogSchema = new mongoose.Schema(
  {
    recipientPhone: { type: String, required: true, index: true },
    templateName: { type: String, required: true },
    eventType: { type: String, required: true, index: true },
    appointment: { type: mongoose.Schema.Types.ObjectId, ref: 'Appointment', index: true },
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', index: true },
    metaMessageId: { type: String, index: true },
    status: {
      type: String,
      enum: ['pending', 'sent', 'delivered', 'read', 'failed', 'skipped'],
      default: 'pending',
      index: true,
    },
    errorCode: { type: String },
    errorMessage: { type: String },
    payload: { type: mongoose.Schema.Types.Mixed },
    sentAt: { type: Date },
    deliveredAt: { type: Date },
    readAt: { type: Date },
    failedAt: { type: Date },
  },
  {
    timestamps: true,
  }
);

WhatsAppLogSchema.index({ createdAt: -1 });

module.exports = mongoose.model('WhatsAppLog', WhatsAppLogSchema);
