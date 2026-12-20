const mongoose = require('mongoose');

const AppointmentSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  patient: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient' },
  patientName: { type: String, required: true },
  patientEmail: { type: String },
  patientPhone: { type: String },
  slot: { type: mongoose.Schema.Types.ObjectId, ref: 'Slot', required: false },
  source: {
    type: String,
    enum: ['website', 'walkin_admin', 'qr_checkin'],
    default: 'website',
  },
  status: {
    type: String,
    enum: ['pending', 'confirmed', 'rejected', 'cancelled', 'completed', 'missed'],
    default: 'pending',
  },
  consultation_type: {
    type: String,
    enum: ['online', 'offline'],
    default: 'offline',
  },
  payment_status: {
    type: String,
    enum: ['pending', 'paid', 'failed', 'refunded'],
    default: 'pending',
  },
  paymentMethod: {
    type: String,
    enum: ['online', 'offline', 'cash', 'upi', 'card'],
    default: 'offline',
  },
  paidAt: { type: Date },
  paymentNotes: { type: String },
  concern: { type: String },
  customConcern: { type: String },
  address: { type: String },
  city: { type: String },
  pincode: { type: String },
  medicineDuration: { type: String },
  courierCharge: { type: Number, default: 0 },
  age: { type: Number },
  appointmentDate: { type: Date },
  appointmentTime: { type: String },
  razorpayOrderId: { type: String },
  razorpayPaymentId: { type: String },
  razorpaySignature: { type: String },
  bookingType: {
    type: String,
    enum: ['ONLINE', 'OFFLINE', 'online', 'offline'],
    default: 'ONLINE',
  },
  planType: {
    type: String,
    enum: ['FIFTEEN_DAYS', 'SEVEN_DAYS', 'ONE_MONTH', null],
    default: null,
  },
  planDuration: {
    type: Number,
    default: null,
  },
  baseAmount: { type: Number },
  deliveryCharge: { type: Number, default: 0 },
  totalAmount: { type: Number },
  customerId: { type: String },
  leadId: { type: String },
  amount: { type: Number },
  reason: { type: String },
  notes: { type: String },
  whatsappOptIn: { type: Boolean, default: false },
  whatsappOptInAt: { type: Date },
  confirmationWhatsappSentAt: { type: Date, default: null },
  cancellationWhatsappSentAt: { type: Date, default: null },
  missedWhatsappSentAt: { type: Date, default: null },
  completedWhatsappSentAt: { type: Date, default: null },
  reminder24hSentAt: { type: Date, default: null },
  reminder24hClaimedAt: { type: Date, default: null },
  reminder24hFailedAt: { type: Date, default: null },
  reminderEmailSentAt: { type: Date, default: null },
  reschedule_history: [
    {
      from_slot: { type: mongoose.Schema.Types.ObjectId, ref: 'Slot' },
      to_slot: { type: mongoose.Schema.Types.ObjectId, ref: 'Slot' },
      requested_at: { type: Date, default: Date.now },
      approved_at: { type: Date },
      status: { type: String, enum: ['requested', 'approved', 'rejected'], default: 'approved' },
      reason: { type: String },
    },
  ],
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

AppointmentSchema.pre('save', function save(next) {
  this.updatedAt = new Date();
  next();
});

AppointmentSchema.index({ razorpayOrderId: 1 });
AppointmentSchema.index({ slot: 1 });
AppointmentSchema.index({ status: 1 });
AppointmentSchema.index({ payment_status: 1 });
AppointmentSchema.index({ appointmentDate: 1 });
AppointmentSchema.index({ createdAt: 1 });

module.exports = mongoose.model('Appointment', AppointmentSchema);
