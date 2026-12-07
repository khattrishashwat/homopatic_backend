const mongoose = require('mongoose');

const WhatsAppLogSchema = new mongoose.Schema(
  {
    recipientPhone: { type: String, required: true, index: true },
    templateName: { type: String, required: true },
    eventType: { type: String, required: true, index: true },
    appointment: { type: mongoose.Schema.Types.ObjectId, ref: 'Appointment', index: true },
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', index: true },
    metaMessageId: { type: String, index: true },
    metaStatus: { type: String },
    status: {
      type: String,
      enum: ['pending', 'sent', 'delivered', 'read', 'failed', 'skipped'],
      default: 'pending',
      index: true,
    },
    transientFailure: { type: Boolean, default: false },
    retryCount: { type: Number, default: 0 },
    maxRetries: { type: Number, default: 3 },
    retryStatus: {
      type: String,
      enum: ['none', 'scheduled', 'exhausted', 'superseded', 'completed'],
      default: 'none',
      index: true,
    },
    nextRetryAt: { type: Date, default: null, index: true },
    retryClaimedAt: { type: Date, default: null },
    contextData: { type: mongoose.Schema.Types.Mixed },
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
WhatsAppLogSchema.index({ status: 1, retryStatus: 1, nextRetryAt: 1 });

module.exports = mongoose.model('WhatsAppLog', WhatsAppLogSchema);
