const DEFAULT_GRAPH_API_VERSION = 'v21.0';
const DEFAULT_TEMPLATE_LANG = 'en';

function getGraphApiVersion() {
  const version = (process.env.WHATSAPP_GRAPH_API_VERSION || DEFAULT_GRAPH_API_VERSION).trim();
  return version || DEFAULT_GRAPH_API_VERSION;
}

function getTemplateLanguage() {
  const lang = (process.env.WHATSAPP_TEMPLATE_LANG || DEFAULT_TEMPLATE_LANG).trim();
  return lang || DEFAULT_TEMPLATE_LANG;
}

/**
 * Meta WhatsApp template parameters must not contain newlines, tabs, or >4 consecutive spaces.
 */
function sanitizeParam(value, fallback = '-') {
  if (value === undefined || value === null) return fallback;
  const cleaned = String(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || fallback;
}

function formatISTDate(value) {
  if (!value) return 'Scheduled Date';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatISTTime(value) {
  if (!value) return 'Scheduled Time';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

function formatCurrencyINR(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return 'INR 0';
  return `Rs. ${num.toLocaleString('en-IN')}`;
}

function getBookingRef(appointment) {
  if (!appointment?._id) return 'APPT';
  return `#APPT-${String(appointment._id).slice(-8).toUpperCase()}`;
}

function resolveAppointmentDateTime(appointment, slot) {
  const resolvedSlot = slot || appointment?.slot;
  const start = resolvedSlot?.startTime || appointment?.appointmentDate;
  const dateStr = start ? formatISTDate(start) : 'Scheduled Date';
  const timeStr = resolvedSlot?.startTime
    ? formatISTTime(resolvedSlot.startTime)
    : sanitizeParam(appointment?.appointmentTime, 'Scheduled Time');
  return { dateStr, timeStr };
}

function resolveConsultationType(appointment) {
  const raw = appointment?.bookingType || appointment?.consultation_type || 'offline';
  return String(raw).toLowerCase() === 'online' ? 'Online Consultation' : 'Clinic Visit';
}

const TEMPLATE_DEFINITIONS = {
  appointment_confirmed: {
    envVar: 'WHATSAPP_TPL_APPOINTMENT_CONFIRMED',
    defaultName: 'mdh_appointment_confirmed',
    category: 'UTILITY',
    description: '1. Appointment – Patient confirmation',
    buildParams: ({ appointment, slot }) => {
      const { dateStr, timeStr } = resolveAppointmentDateTime(appointment, slot);
      return [
        sanitizeParam(appointment?.patientName, 'Patient'),
        sanitizeParam(getBookingRef(appointment)),
        sanitizeParam(resolveConsultationType(appointment)),
        sanitizeParam(dateStr),
        sanitizeParam(timeStr),
      ];
    },
  },
  contact_acknowledgement: {
    envVar: 'WHATSAPP_TPL_CONTACT_ACK',
    defaultName: 'mdh_contact_acknowledgement',
    category: 'UTILITY',
    description: '2. Contact Form – User acknowledgement',
    buildParams: ({ name }) => [sanitizeParam(name, 'Visitor')],
  },
  order_confirmed: {
    envVar: 'WHATSAPP_TPL_ORDER_CONFIRMED',
    defaultName: 'mdh_order_confirmed',
    category: 'UTILITY',
    description: '3. Product Order – Customer confirmation',
    buildParams: ({ order }) => [
      sanitizeParam(order?.customer_name, 'Customer'),
      sanitizeParam(order?.order_number || String(order?._id || 'ORDER')),
      sanitizeParam(formatCurrencyINR(order?.total)),
    ],
  },
  appointment_cancelled_paid: {
    envVar: 'WHATSAPP_TPL_APPOINTMENT_CANCELLED_PAID',
    defaultName: 'mdh_appointment_cancelled_paid',
    category: 'UTILITY',
    description: '4. Appointment Cancellation – Paid/Refunded',
    buildParams: ({ appointment, slot }) => {
      const { dateStr, timeStr } = resolveAppointmentDateTime(appointment, slot);
      const amount = appointment?.totalAmount !== undefined ? appointment.totalAmount : appointment?.amount;
      return [
        sanitizeParam(appointment?.patientName, 'Patient'),
        sanitizeParam(getBookingRef(appointment)),
        sanitizeParam(dateStr),
        sanitizeParam(timeStr),
        sanitizeParam(formatCurrencyINR(amount)),
      ];
    },
  },
  appointment_cancelled_unpaid: {
    envVar: 'WHATSAPP_TPL_APPOINTMENT_CANCELLED_UNPAID',
    defaultName: 'mdh_appointment_cancelled_unpaid',
    category: 'UTILITY',
    description: '5. Appointment Cancellation – Unpaid',
    buildParams: ({ appointment, slot }) => {
      const { dateStr, timeStr } = resolveAppointmentDateTime(appointment, slot);
      return [
        sanitizeParam(appointment?.patientName, 'Patient'),
        sanitizeParam(getBookingRef(appointment)),
        sanitizeParam(dateStr),
        sanitizeParam(timeStr),
      ];
    },
  },
  appointment_missed: {
    envVar: 'WHATSAPP_TPL_APPOINTMENT_MISSED',
    defaultName: 'mdh_appointment_missed',
    category: 'UTILITY',
    description: '6. Missed Appointment – Patient',
    buildParams: ({ appointment, slot }) => {
      const { dateStr, timeStr } = resolveAppointmentDateTime(appointment, slot);
      return [
        sanitizeParam(appointment?.patientName, 'Patient'),
        sanitizeParam(getBookingRef(appointment)),
        sanitizeParam(dateStr),
        sanitizeParam(timeStr),
      ];
    },
  },
  order_payment_pending: {
    envVar: 'WHATSAPP_TPL_ORDER_PAYMENT_PENDING',
    defaultName: 'mdh_order_payment_pending',
    category: 'UTILITY',
    description: '7. Product Order – Payment Pending',
    buildParams: ({ order }) => [
      sanitizeParam(order?.customer_name, 'Customer'),
      sanitizeParam(order?.order_number || String(order?._id || 'ORDER')),
      sanitizeParam(formatCurrencyINR(order?.total)),
    ],
  },
  order_payment_completed: {
    envVar: 'WHATSAPP_TPL_ORDER_PAYMENT_COMPLETED',
    defaultName: 'mdh_order_payment_completed',
    category: 'UTILITY',
    description: '8. Product Order – Payment Completed (consolidated confirmation)',
    buildParams: ({ order }) => [
      sanitizeParam(order?.customer_name, 'Customer'),
      sanitizeParam(order?.order_number || String(order?._id || 'ORDER')),
      sanitizeParam(formatCurrencyINR(order?.total)),
    ],
  },
  appointment_reminder_24h: {
    envVar: 'WHATSAPP_TPL_APPOINTMENT_REMINDER_24H',
    defaultName: 'mdh_appointment_reminder_24h',
    category: 'UTILITY',
    description: '9. Appointment Reminder – 24 hours before',
    buildParams: ({ appointment, slot }) => {
      const { dateStr, timeStr } = resolveAppointmentDateTime(appointment, slot);
      return [
        sanitizeParam(appointment?.patientName, 'Patient'),
        sanitizeParam(getBookingRef(appointment)),
        sanitizeParam(resolveConsultationType(appointment)),
        sanitizeParam(dateStr),
        sanitizeParam(timeStr),
      ];
    },
  },
};

function resolveTemplate(eventType, context = {}) {
  const def = TEMPLATE_DEFINITIONS[eventType];
  if (!def) {
    throw new Error(`Unknown WhatsApp template eventType: ${eventType}`);
  }
  const templateName = (process.env[def.envVar] || def.defaultName).trim();
  const languageCode = getTemplateLanguage();
  const bodyParameters = def.buildParams(context);

  return {
    eventType,
    templateName,
    languageCode,
    bodyParameters,
    components: [
      {
        type: 'body',
        parameters: bodyParameters.map((text) => ({ type: 'text', text })),
      },
    ],
  };
}

module.exports = {
  DEFAULT_GRAPH_API_VERSION,
  DEFAULT_TEMPLATE_LANG,
  TEMPLATE_DEFINITIONS,
  getGraphApiVersion,
  getTemplateLanguage,
  sanitizeParam,
  formatISTDate,
  formatISTTime,
  formatCurrencyINR,
  resolveTemplate,
};
