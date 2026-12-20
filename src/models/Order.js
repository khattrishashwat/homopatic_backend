const mongoose = require('mongoose');

const OrderSchema = new mongoose.Schema({
  order_number: { type: String, unique: true, required: true }, // e.g., ORD-001
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  items: [
    {
      product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
      quantity: { type: Number, required: true },
      price: { type: Number, required: true },
    },
  ],
  subtotal: { type: Number, required: true },
  tax: { type: Number, default: 0 },
  shipping_cost: { type: Number, default: 0 },
  discount: { type: Number, default: 0 },
  total: { type: Number, required: true },
  customer_name: { type: String, required: true },
  customer_email: { type: String, required: true },
  customer_phone: { type: String, required: true },
  shipping_address: {
    street: { type: String },
    city: { type: String },
    state: { type: String },
    postal_code: { type: String },
    country: { type: String, default: 'India' },
  },
  payment: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment' },
  coupon: { type: mongoose.Schema.Types.ObjectId, ref: 'Coupon' },
  coupon_code: { type: String, uppercase: true, trim: true },
  coupon_discount_type: { type: String },
  coupon_discount_value: { type: Number },
  razorpay_order_id: { type: String },
  razorpay_payment_id: { type: String },
  razorpay_signature: { type: String },
  order_status: {
    type: String,
    enum: ['pending', 'processing', 'shipped', 'dispatched', 'delivered', 'cancelled', 'refunded'],
    default: 'pending',
  },
  payment_status: {
    type: String,
    enum: ['pending', 'completed', 'failed', 'refunded'],
    default: 'pending',
  },
  dispatch_date: { type: Date },
  tracking_number: { type: String, trim: true },
  courier_name: { type: String, trim: true },
  notes: { type: String },
  whatsappOptIn: { type: Boolean, default: false },
  whatsappOptInAt: { type: Date },
  pendingPaymentWhatsappSentAt: { type: Date, default: null },
  pendingPaymentWhatsappFailedAt: { type: Date, default: null },
  completedPaymentWhatsappSentAt: { type: Date, default: null },
  dispatchedWhatsappSentAt: { type: Date, default: null },
  deliveredWhatsappSentAt: { type: Date, default: null },
  created_at: { type: Date, default: Date.now },
  updated_at: { type: Date, default: Date.now },
});

OrderSchema.index({ razorpay_order_id: 1 });
OrderSchema.index({ customer_phone: 1 });
OrderSchema.index({ order_status: 1 });
OrderSchema.index({ payment_status: 1 });

module.exports = mongoose.model('Order', OrderSchema);
