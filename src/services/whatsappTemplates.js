const DEFAULT_GRAPH_API_VERSION = 'v21.0';
const DEFAULT_TEMPLATE_LANG = 'en';

function getGraphApiVersion() {
  const version = (process.env.WHATSAPP_GRAPH_API_VERSION || DEFAULT_GRAPH_API_VERSION).trim();
  return version || DEFAULT_GRAPH_API_VERSION;
}

function getTemplateLanguage(eventType) {
  if (eventType && TEMPLATE_DEFINITIONS[eventType]?.langEnvVar) {
    const perTemplateLang = (process.env[TEMPLATE_DEFINITIONS[eventType].langEnvVar] || '').trim();
    if (perTemplateLang) return perTemplateLang;
  }
  const lang = (process.env.WHATSAPP_TEMPLATE_LANG || DEFAULT_TEMPLATE_LANG).trim();
  return lang || DEFAULT_TEMPLATE_LANG;
}

function isPlaceholderTemplateName(name) {
  if (!name || typeof name !== 'string') return true;
  const trimmed = name.trim();
  return !trimmed || trimmed.includes('your_') || trimmed.includes('placeholder');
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

function resolveConsultationType(appointment, explicitType) {
  const raw = explicitType || appointment?.consultation_type || appointment?.bookingType || 'offline';
  return String(raw).toLowerCase() === 'online' ? 'Online Consultation' : 'Clinic Visit';
}

const TEMPLATE_DEFINITIONS = {
  appointment_confirmed: {
    envVar: 'WHATSAPP_TPL_APPOINTMENT_CONFIRMED',
    langEnvVar: 'WHATSAPP_TPL_LANG_APPOINTMENT_CONFIRMED',
    defaultName: 'mdh_appointment_confirmed_v2',
    category: 'UTILITY',
    expectedParamCount: 5,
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
    langEnvVar: 'WHATSAPP_TPL_LANG_CONTACT_ACK',
    defaultName: 'mdh_contact_acknowledgement',
    category: 'UTILITY',
    expectedParamCount: 1,
    description: '2. Contact Form – User acknowledgement',
    buildParams: ({ name }) => [sanitizeParam(name, 'Visitor')],
  },
  order_confirmed: {
    envVar: 'WHATSAPP_TPL_ORDER_CONFIRMED',
    langEnvVar: 'WHATSAPP_TPL_LANG_ORDER_CONFIRMED',
    defaultName: 'mdh_order_confirmed',
    category: 'UTILITY',
    expectedParamCount: 3,
    description: '3. Product Order – Customer confirmation (reserved; consolidated into order_payment_completed)',
    buildParams: ({ order }) => [
      sanitizeParam(order?.customer_name, 'Customer'),
      sanitizeParam(order?.order_number || String(order?._id || 'ORDER')),
      sanitizeParam(formatCurrencyINR(order?.total)),
    ],
  },
  appointment_cancelled_paid: {
    envVar: 'WHATSAPP_TPL_APPOINTMENT_CANCELLED_PAID',
    langEnvVar: 'WHATSAPP_TPL_LANG_APPOINTMENT_CANCELLED_PAID',
    defaultName: 'mdh_appointment_cancelled_paid',
    category: 'UTILITY',
    expectedParamCount: 5,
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
    langEnvVar: 'WHATSAPP_TPL_LANG_APPOINTMENT_CANCELLED_UNPAID',
    defaultName: 'mdh_appointment_cancelled_unpaid',
    category: 'UTILITY',
    expectedParamCount: 4,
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
    langEnvVar: 'WHATSAPP_TPL_LANG_APPOINTMENT_MISSED',
    defaultName: 'mdh_appointment_missed',
    category: 'UTILITY',
    expectedParamCount: 4,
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
    langEnvVar: 'WHATSAPP_TPL_LANG_ORDER_PAYMENT_PENDING',
    defaultName: 'mdh_order_payment_pending',
    category: 'UTILITY',
    expectedParamCount: 3,
    description: '7. Product Order – Payment Pending',
    buildParams: ({ order }) => [
      sanitizeParam(order?.customer_name, 'Customer'),
      sanitizeParam(order?.order_number || String(order?._id || 'ORDER')),
      sanitizeParam(formatCurrencyINR(order?.total)),
    ],
  },
  order_payment_completed: {
    envVar: 'WHATSAPP_TPL_ORDER_PAYMENT_COMPLETED',
    langEnvVar: 'WHATSAPP_TPL_LANG_ORDER_PAYMENT_COMPLETED',
    defaultName: 'mdh_order_payment_completed',
    category: 'UTILITY',
    expectedParamCount: 3,
    description: '8. Product Order – Payment Completed (consolidated confirmation)',
    buildParams: ({ order }) => [
      sanitizeParam(order?.customer_name, 'Customer'),
      sanitizeParam(order?.order_number || String(order?._id || 'ORDER')),
      sanitizeParam(formatCurrencyINR(order?.total)),
    ],
  },
  appointment_reminder_24h: {
    envVar: 'WHATSAPP_TPL_APPOINTMENT_REMINDER_24H',
    langEnvVar: 'WHATSAPP_TPL_LANG_APPOINTMENT_REMINDER_24H',
    defaultName: 'mdh_appointment_reminder_24h',
    category: 'UTILITY',
    expectedParamCount: 5,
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
  patient_registered: {
    envVar: 'WHATSAPP_TPL_PATIENT_REGISTERED',
    langEnvVar: 'WHATSAPP_TPL_LANG_PATIENT_REGISTERED',
    defaultName: 'mdh_patient_registration_confirmation',
    category: 'UTILITY',
    expectedParamCount: 2,
    description: '10. New Patient Registration – Clinic Patient ID (MD\'sH/...)',
    buildParams: ({ patient }) => [
      sanitizeParam(patient?.name, 'Patient'),
      sanitizeParam(patient?.patientId, "MD'sH"),
    ],
  },
  order_dispatched: {
    envVar: 'WHATSAPP_TPL_ORDER_DISPATCHED',
    langEnvVar: 'WHATSAPP_TPL_LANG_ORDER_DISPATCHED',
    defaultName: 'mdh_order_dispatched',
    category: 'UTILITY',
    expectedParamCount: 4,
    description: '11. Product Order – Dispatched with Courier & Tracking',
    buildParams: ({ order }) => [
      sanitizeParam(order?.customer_name, 'Customer'),
      sanitizeParam(order?.order_number || String(order?._id || 'ORDER')),
      sanitizeParam(order?.courier_name, 'Courier Partner'),
      sanitizeParam(order?.tracking_number, 'Will be updated shortly'),
    ],
  },
  order_delivered: {
    envVar: 'WHATSAPP_TPL_ORDER_DELIVERED',
    langEnvVar: 'WHATSAPP_TPL_LANG_ORDER_DELIVERED',
    defaultName: 'mdh_order_delivered',
    category: 'UTILITY',
    expectedParamCount: 2,
    description: '12. Product Order – Delivered Confirmation',
    buildParams: ({ order }) => [
      sanitizeParam(order?.customer_name, 'Customer'),
      sanitizeParam(order?.order_number || String(order?._id || 'ORDER')),
    ],
  },
  appointment_rescheduled: {
    envVar: 'WHATSAPP_TPL_APPOINTMENT_RESCHEDULED',
    langEnvVar: 'WHATSAPP_TPL_LANG_APPOINTMENT_RESCHEDULED',
    defaultName: 'mdh_appointment_rescheduled_v2',
    category: 'UTILITY',
    expectedParamCount: 5,
    description: '13. Appointment – Rescheduled Slot Notification',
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
  appointment_consultation_mode_changed: {
    envVar: 'WHATSAPP_TPL_APPOINTMENT_MODE_CHANGED',
    langEnvVar: 'WHATSAPP_TPL_LANG_APPOINTMENT_MODE_CHANGED',
    defaultName: 'mdh_appointment_mode_changed',
    category: 'UTILITY',
    expectedParamCount: 5,
    description: '14. Appointment – Consultation Mode Updated',
    buildParams: ({ appointment, slot, consultationType }) => {
      const { dateStr, timeStr } = resolveAppointmentDateTime(appointment, slot);
      return [
        sanitizeParam(appointment?.patientName, 'Patient'),
        sanitizeParam(getBookingRef(appointment)),
        sanitizeParam(resolveConsultationType(appointment, consultationType)),
        sanitizeParam(dateStr),
        sanitizeParam(timeStr),
      ];
    },
  },
  appointment_completed: {
    envVar: 'WHATSAPP_TPL_APPOINTMENT_COMPLETED',
    langEnvVar: 'WHATSAPP_TPL_LANG_APPOINTMENT_COMPLETED',
    defaultName: 'mdh_appointment_completed',
    category: 'UTILITY',
    expectedParamCount: 3,
    description: '15. Appointment – Completed / Follow-Up',
    buildParams: ({ appointment, slot }) => {
      const { dateStr } = resolveAppointmentDateTime(appointment, slot);
      return [
        sanitizeParam(appointment?.patientName, 'Patient'),
        sanitizeParam(getBookingRef(appointment)),
        sanitizeParam(dateStr),
      ];
    },
  },
};

function getTemplateName(eventType) {
  const def = TEMPLATE_DEFINITIONS[eventType];
  if (!def) {
    throw new Error(`Unknown WhatsApp template eventType: ${eventType}`);
  }
  const configured = process.env[def.envVar];
  const raw = configured !== undefined ? String(configured).trim() : def.defaultName;
  return raw;
}

function validateTemplateConfig(eventType) {
  const def = TEMPLATE_DEFINITIONS[eventType];
  if (!def) {
    return { valid: false, reason: 'unknown_template_event', message: `Unknown WhatsApp template eventType: ${eventType}` };
  }

  const templateName = getTemplateName(eventType);
  if (isPlaceholderTemplateName(templateName)) {
    return {
      valid: false,
      reason: 'missing_template_name',
      message: `Missing or invalid WhatsApp template name for ${eventType} (${def.envVar})`,
    };
  }

  const languageCode = getTemplateLanguage(eventType);
  if (!languageCode) {
    return {
      valid: false,
      reason: 'missing_template_language',
      message: `Missing WhatsApp template language for ${eventType}`,
    };
  }

  return {
    valid: true,
    eventType,
    templateName,
    languageCode,
    expectedParamCount: def.expectedParamCount,
  };
}

function validateAllTemplateConfigs() {
  return Object.keys(TEMPLATE_DEFINITIONS).map((eventType) => validateTemplateConfig(eventType));
}

function resolveTemplate(eventType, context = {}) {
  const def = TEMPLATE_DEFINITIONS[eventType];
  if (!def) {
    throw new Error(`Unknown WhatsApp template eventType: ${eventType}`);
  }

  const configCheck = validateTemplateConfig(eventType);
  if (!configCheck.valid) {
    const err = new Error(configCheck.message);
    err.code = configCheck.reason;
    throw err;
  }

  const bodyParameters = def.buildParams(context);
  if (!Array.isArray(bodyParameters) || bodyParameters.length !== def.expectedParamCount) {
    const err = new Error(
      `Template ${eventType} expected ${def.expectedParamCount} parameters, got ${Array.isArray(bodyParameters) ? bodyParameters.length : 0}`
    );
    err.code = 'invalid_template_param_count';
    throw err;
  }

  return {
    eventType,
    templateName: configCheck.templateName,
    languageCode: configCheck.languageCode,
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
  getTemplateName,
  validateTemplateConfig,
  validateAllTemplateConfigs,
  sanitizeParam,
  formatISTDate,
  formatISTTime,
  formatCurrencyINR,
  resolveTemplate,
};
