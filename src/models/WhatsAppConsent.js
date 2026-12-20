const mongoose = require('mongoose');

const WhatsAppConsentSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true, unique: true, index: true },
    optedIn: { type: Boolean, default: false },
    optedOut: { type: Boolean, default: false },
    source: {
      type: String,
      enum: ['appointment_form', 'contact_form', 'checkout_form', 'qr_checkin', 'walkin_admin', 'admin', 'webhook_reply', 'unknown'],
      default: 'unknown',
    },
    optedInAt: { type: Date },
    optedOutAt: { type: Date },
    optOutReason: { type: String },
    lastUpdatedAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('WhatsAppConsent', WhatsAppConsentSchema);
