const mongoose = require('mongoose');

const SlotSchema = new mongoose.Schema({
  startTime: { type: Date, required: true },
  endTime: { type: Date, required: true },
  available: { type: Boolean, default: true },
  bookingType: {
    type: String,
    enum: ['online', 'offline', 'both'],
    default: 'both',
  },
  durationMinutes: { type: Number, default: 30 },
  doctor: { type: String },
  createdAt: { type: Date, default: Date.now },
});

SlotSchema.virtual('startHour').get(function getStartHour() {
  if (!this.startTime) return '';
  return this.startTime.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false });
});

SlotSchema.virtual('endHour').get(function getEndHour() {
  if (!this.endTime) return '';
  return this.endTime.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false });
});

SlotSchema.set('toJSON', { virtuals: true });
SlotSchema.set('toObject', { virtuals: true });

module.exports = mongoose.model('Slot', SlotSchema);
