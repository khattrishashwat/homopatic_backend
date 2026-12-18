const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');
const Email = require('../models/Email');
const {
  generateAppointmentUserEmail,
  generateAppointmentAdminEmail,
  generateContactUserEmail,
  generateContactAdminEmail,
  generateOrderUserEmail,
  generateOrderAdminEmail,
  generateAppointmentReminderEmail,
} = require('../emails/templates');
const {
  CLINIC_INFO,
  wrapEmail,
  renderTableRow,
  renderCallout,
  formatDate,
  formatTime,
} = require('../emails/templates/emailBase');

const CLINIC_LOGO_CID = 'clinic-logo@mdshomoeopathy.com';
const CLINIC_LOGO_FILE_PATH = [
  path.resolve(__dirname, '..', '..', 'assets', 'md-logo.png'),
  path.resolve(__dirname, '..', '..', '..', 'assets', 'md-logo.png'),
].find((p) => fs.existsSync(p));

/**
 * Initialize Nodemailer transporter with Hostinger SMTP configuration
 */
const getTransporter = () => {
  const host = process.env.EMAIL_HOST || 'smtp.hostinger.com';
  const port = Number(process.env.EMAIL_PORT) || 465;
  const secure = process.env.EMAIL_SECURE === 'true' || port === 465;
  const user = process.env.EMAIL_USER;
  const pass = process.env.EMAIL_PASSWORD;

  return nodemailer.createTransport({
    host,
    port,
    secure,
    auth: {
      user,
      pass,
    },
    tls: {
      rejectUnauthorized: true,
    },
  });
};

const transporter = getTransporter();

/**
 * Verify transporter connection safely without throwing
 */
exports.verifyTransporter = async () => {
  try {
    await transporter.verify();
    console.log('[EmailService] Nodemailer Hostinger SMTP connected successfully.');
    return true;
  } catch (error) {
    const safeError = error.message ? error.message.replace(process.env.EMAIL_PASSWORD || '___NONE___', '******') : 'Unknown error';
    console.warn('[EmailService] Hostinger SMTP verification note:', safeError);
    return false;
  }
};

/**
 * Central email sending function
 * Creates DB record before sending, dispatches via Nodemailer, updates DB record
 * @param {Object} data - Email parameters
 * @returns {Promise<Object|null>} Saved Email record
 */
exports.sendEmail = async (data = {}) => {
  const {
    to,
    subject,
    html,
    emailType = 'generic',
    userId,
    appointmentId,
    orderId,
    replyTo,
    from,
  } = data;

  if (!to || typeof to !== 'string' || !to.includes('@')) {
    console.log('[EmailService] Skipped: No valid recipient email provided:', to);
    return null;
  }

  const recipient = to.trim();
  let emailRecord = null;

  try {
    // 1. Create DB record before sending with 'pending' status
    emailRecord = await Email.create({
      user: userId || undefined,
      appointment: appointmentId || undefined,
      order: orderId || undefined,
      to_email: recipient,
      subject,
      html_content: html,
      email_type: emailType,
      status: 'pending',
    });

    const senderEmail = from || process.env.EMAIL_FROM || process.env.EMAIL_USER || 'drparthbhargava@mdshomoeopathy.com';
    let outgoingHtml = html;
    const attachments = Array.isArray(data.attachments) ? [...data.attachments] : [];

    // Embed local clinic logo via MIME CID so Gmail/Outlook display it reliably even if remote images are blocked
    if (
      !process.env.CLINIC_LOGO_URL &&
      CLINIC_LOGO_FILE_PATH &&
      typeof outgoingHtml === 'string' &&
      outgoingHtml.includes(CLINIC_INFO.logoUrl)
    ) {
      outgoingHtml = outgoingHtml.split(CLINIC_INFO.logoUrl).join(`cid:${CLINIC_LOGO_CID}`);
      attachments.push({
        filename: 'md-logo.png',
        path: CLINIC_LOGO_FILE_PATH,
        cid: CLINIC_LOGO_CID,
        contentDisposition: 'inline',
      });
    }

    const mailOptions = {
      from: `"MD's Homoeopathy" <${senderEmail}>`,
      to: recipient,
      cc: process.env.EMAIL_CC,
      subject,
      html: outgoingHtml,
      ...(attachments.length > 0 ? { attachments } : {}),
    };

    if (replyTo && typeof replyTo === 'string' && replyTo.includes('@')) {
      mailOptions.replyTo = replyTo.trim();
    }

    console.log(`[EmailService] Dispatching [${emailType}] to ${recipient}: "${subject}"`);

    // 2. Dispatch via Nodemailer
    const info = await transporter.sendMail(mailOptions);

    console.log(`[EmailService] Sent successfully to ${recipient}. MessageId: ${info?.messageId}`);

    // 3. Mark as sent only after successful dispatch
    emailRecord.status = 'sent';
    emailRecord.sent_at = new Date();
    emailRecord.message_id = info?.messageId;
    emailRecord.sendgrid_message_id = info?.messageId; // Preserve legacy field compatibility
    await emailRecord.save();

    return emailRecord;
  } catch (error) {
    const password = process.env.EMAIL_PASSWORD || '___NONE___';
    const safeError = error.message ? error.message.split(password).join('******') : 'Unknown email error';
    console.error(`[EmailService Error sending ${emailType} to ${recipient}]:`, safeError);

    if (emailRecord) {
      emailRecord.status = 'failed';
      emailRecord.error_message = safeError;
      await emailRecord.save().catch((saveErr) => {
        console.error('[EmailService] Error updating email failure status:', saveErr.message);
      });
    }

    return emailRecord;
  }
};

/**
 * Send Patient and Admin Appointment Booking Emails
 * @param {Object} appointment - Appointment document
 * @param {Object} slot - Slot document
 * @returns {Promise<Object>} { userEmailResult, adminEmailResult }
 */
exports.sendAppointmentBookingEmails = async (appointment, slot) => {
  const results = { userEmailResult: null, adminEmailResult: null };

  try {
    let apptDoc = appointment.toObject ? appointment.toObject() : { ...appointment };
    if (!apptDoc.customerId) {
      const Patient = require('../models/Patient');
      let patientObj = null;
      if (apptDoc.patient && typeof apptDoc.patient === 'object' && apptDoc.patient.patientId) {
        apptDoc.customerId = apptDoc.patient.patientId;
      } else if (apptDoc.patient) {
        patientObj = await Patient.findById(apptDoc.patient).lean().catch(() => null);
      } else if (apptDoc.patientPhone) {
        patientObj = await Patient.findOne({ phone: apptDoc.patientPhone }).lean().catch(() => null);
      }
      if (patientObj) {
        apptDoc.patient = patientObj;
        apptDoc.customerId = patientObj.patientId;
      }
    }

    const patientEmail = apptDoc.patientEmail;
    const adminEmail = process.env.ADMIN_EMAIL || 'drparthbhargava@mdshomoeopathy.com';

    // A) Send to Patient
    if (patientEmail && patientEmail.includes('@')) {
      const userHtml = generateAppointmentUserEmail({ appointment: apptDoc, slot });
      results.userEmailResult = await exports.sendEmail({
        to: patientEmail,
        subject: "Appointment Booking Confirmed - MD's Homoeopathy",
        html: userHtml,
        emailType: 'appointment_user',
        userId: apptDoc.user,
        appointmentId: apptDoc._id,
      });
    } else {
      console.log('[EmailService] No patient email available for appointment confirmation:', apptDoc._id);
    }

    // B) Send to Admin
    if (adminEmail && adminEmail.includes('@')) {
      const adminHtml = generateAppointmentAdminEmail({ appointment: apptDoc, slot });
      results.adminEmailResult = await exports.sendEmail({
        to: adminEmail,
        subject: `New Appointment Booked - ${apptDoc.patientName || 'Patient'}${apptDoc.customerId ? ` (${apptDoc.customerId})` : ''}`,
        html: adminHtml,
        emailType: 'appointment_admin',
        userId: apptDoc.user,
        appointmentId: apptDoc._id,
      });
    }
  } catch (err) {
    console.error('[EmailService.sendAppointmentBookingEmails Error]:', err.message);
  }

  return results;
};

/**
 * Send Appointment Status Update Email (cancelled, rejected, confirmed)
 */
exports.sendAppointmentStatusEmail = async (appointment, status) => {
  const results = { userEmailResult: null, adminEmailResult: null };
  try {
    let apptDoc = appointment.toObject ? appointment.toObject() : { ...appointment };
    const patientName = apptDoc.patientName || 'Patient';
    const patientId = apptDoc.customerId || (apptDoc.patient && apptDoc.patient.patientId) || '';
    const bookingId = apptDoc._id ? `#APPT-${String(apptDoc._id).slice(-8).toUpperCase()}` : '';
    const patientEmail = apptDoc.patientEmail;
    const adminEmail = process.env.ADMIN_EMAIL || 'drparthbhargava@mdshomoeopathy.com';

    const statusTitle = status.charAt(0).toUpperCase() + status.slice(1);
    const badgeColor = status === 'confirmed' ? '#047857' : (status === 'cancelled' ? '#b91c1c' : '#d97706');

    const adminHtml = wrapEmail({
      subtitle: `Appointment Status: ${statusTitle}`,
      content: `
        <div style="font-size: 15px; line-height: 1.6; color: #334155;">
          <p>The status of appointment <strong>${bookingId}</strong> has been updated to <strong style="color: ${badgeColor};">${statusTitle}</strong>.</p>
          <table border="0" cellpadding="0" cellspacing="0" role="presentation" width="100%" style="border-collapse: collapse; margin: 20px 0; border: 1px solid #e2e8f0; border-radius: 8px;">
            ${renderTableRow('Booking Reference ID', `<span style="font-family: monospace; font-weight: 700;">${bookingId}</span>`, false)}
            ${patientId ? renderTableRow('Patient ID', `<span style="font-family: monospace; font-weight: 700; color: #047857;">${patientId}</span>`, true) : ''}
            ${renderTableRow('Patient Name', `<strong>${patientName}</strong>`, false)}
            ${renderTableRow('Phone Number', apptDoc.patientPhone || '-', true)}
            ${renderTableRow('Status', `<strong style="color: ${badgeColor}; text-transform: uppercase;">${status}</strong>`, false)}
            ${renderTableRow('Updated At', formatDate(new Date()) + ' ' + formatTime(new Date()), true)}
          </table>
        </div>
      `,
    });

    if (adminEmail) {
      results.adminEmailResult = await exports.sendEmail({
        to: adminEmail,
        subject: `Appointment ${statusTitle} - ${patientName}${patientId ? ` (${patientId})` : ''}`,
        html: adminHtml,
        emailType: 'appointment_admin_status',
        appointmentId: apptDoc._id,
      });
    }

    if (patientEmail && patientEmail.includes('@')) {
      const userHtml = wrapEmail({
        subtitle: `Appointment Update: ${statusTitle}`,
        content: `
          <div style="font-size: 15px; line-height: 1.6; color: #334155;">
            <p>Dear <strong>${patientName}</strong>${patientId ? ` (Patient ID: ${patientId})` : ''},</p>
            <p>Your appointment <strong>${bookingId}</strong> with Dr. Parth Bhargava at MD's Homoeopathy has been updated to <strong style="color: ${badgeColor};">${statusTitle}</strong>.</p>
            ${status === 'cancelled' ? renderCallout('Your appointment has been cancelled. If this was not requested by you, please reach out to us at +91 7668610031.', 'alert') : ''}
            <div style="margin-top: 20px; font-size: 13px; color: #64748b;">
              For any questions or to book another time, feel free to contact us at +91 7668610031 or visit <a href="https://mdshomoeopathy.com">mdshomoeopathy.com</a>.
            </div>
          </div>
        `,
      });

      results.userEmailResult = await exports.sendEmail({
        to: patientEmail,
        subject: `Appointment ${statusTitle} - MD's Homoeopathy`,
        html: userHtml,
        emailType: 'appointment_user_status',
        appointmentId: apptDoc._id,
      });
    }
  } catch (err) {
    console.error('[sendAppointmentStatusEmail error]:', err.message);
  }
  return results;
};

/**
 * Send Appointment Rescheduled Email
 */
exports.sendAppointmentRescheduleEmail = async (appointment, newSlot, previousSlot, reason) => {
  const results = { userEmailResult: null, adminEmailResult: null };
  try {
    let apptDoc = appointment.toObject ? appointment.toObject() : { ...appointment };
    const patientName = apptDoc.patientName || 'Patient';
    const patientId = apptDoc.customerId || (apptDoc.patient && apptDoc.patient.patientId) || '';
    const bookingId = apptDoc._id ? `#APPT-${String(apptDoc._id).slice(-8).toUpperCase()}` : '';
    const patientEmail = apptDoc.patientEmail;
    const adminEmail = process.env.ADMIN_EMAIL || 'drparthbhargava@mdshomoeopathy.com';

    const newDate = newSlot?.startTime ? formatDate(newSlot.startTime) : '-';
    const newTime = newSlot?.startTime ? formatTime(newSlot.startTime) : '-';

    const adminHtml = wrapEmail({
      subtitle: 'Appointment Rescheduled',
      content: `
        <div style="font-size: 15px; line-height: 1.6; color: #334155;">
          <p>Appointment <strong>${bookingId}</strong> for <strong>${patientName}</strong> has been rescheduled.</p>
          <table border="0" cellpadding="0" cellspacing="0" role="presentation" width="100%" style="border-collapse: collapse; margin: 20px 0; border: 1px solid #e2e8f0; border-radius: 8px;">
            ${renderTableRow('Booking Reference ID', `<span style="font-family: monospace; font-weight: 700;">${bookingId}</span>`, false)}
            ${patientId ? renderTableRow('Patient ID', `<span style="font-family: monospace; font-weight: 700; color: #047857;">${patientId}</span>`, true) : ''}
            ${renderTableRow('Patient Name', `<strong>${patientName}</strong>`, false)}
            ${renderTableRow('Phone Number', apptDoc.patientPhone || '-', true)}
            ${renderTableRow('New Date', `<strong>${newDate}</strong>`, false)}
            ${renderTableRow('New Time Slot', `<strong style="color: #047857;">${newTime}</strong>`, true)}
            ${reason ? renderTableRow('Reason for Reschedule', reason, false) : ''}
          </table>
        </div>
      `,
    });

    if (adminEmail) {
      results.adminEmailResult = await exports.sendEmail({
        to: adminEmail,
        subject: `Appointment Rescheduled - ${patientName}${patientId ? ` (${patientId})` : ''}`,
        html: adminHtml,
        emailType: 'appointment_admin_rescheduled',
        appointmentId: apptDoc._id,
      });
    }

    if (patientEmail && patientEmail.includes('@')) {
      const userHtml = wrapEmail({
        subtitle: 'Appointment Rescheduled',
        content: `
          <div style="font-size: 15px; line-height: 1.6; color: #334155;">
            <p>Dear <strong>${patientName}</strong>${patientId ? ` (Patient ID: ${patientId})` : ''},</p>
            <p>Your appointment with Dr. Parth Bhargava has been rescheduled to:</p>
            <div style="background-color: #ecfdf5; border-left: 4px solid #10b981; padding: 14px 18px; border-radius: 6px; margin: 16px 0;">
              <p style="margin: 0; font-size: 16px; font-weight: 700; color: #047857;">${newDate} at ${newTime}</p>
            </div>
            <p>Booking ID: <strong>${bookingId}</strong></p>
            <p style="font-size: 13px; color: #64748b; margin-top: 20px;">If you need further assistance, please contact us at +91 7668610031.</p>
          </div>
        `,
      });

      results.userEmailResult = await exports.sendEmail({
        to: patientEmail,
        subject: `Appointment Rescheduled - MD's Homoeopathy`,
        html: userHtml,
        emailType: 'appointment_user_rescheduled',
        appointmentId: apptDoc._id,
      });
    }
  } catch (err) {
    console.error('[sendAppointmentRescheduleEmail error]:', err.message);
  }
  return results;
};

/**
 * Legacy wrapper: Send appointment confirmation
 * Maintains backward compatibility with existing callers
 */
exports.sendAppointmentConfirmation = async (appointment, recipient, slot) => {
  const toEmail = recipient?.email || appointment.patientEmail;
  if (!toEmail) return null;

  const isAdmin = toEmail === process.env.ADMIN_EMAIL || recipient?.name === 'Clinic Admin';
  const html = isAdmin
    ? generateAppointmentAdminEmail({ appointment, slot })
    : generateAppointmentUserEmail({ appointment, slot });

  const subject = isAdmin
    ? `New Appointment Booked - ${appointment.patientName || 'Patient'}`
    : "Appointment Booking Confirmed - MD's Homoeopathy";

  const emailType = isAdmin ? 'appointment_admin' : 'appointment_user';

  return exports.sendEmail({
    to: toEmail,
    subject,
    html,
    emailType,
    userId: recipient?._id || appointment.user,
    appointmentId: appointment._id,
  });
};

/**
 * Send Appointment Reminder (Tomorrow / Upcoming)
 * @param {Object} appointment - Appointment document
 * @param {Object} user - User / patient object
 * @returns {Promise<Object|null>}
 */
exports.sendAppointmentReminder = async (appointment, user = {}) => {
  try {
    const toEmail = user.email || appointment.patientEmail;
    if (!toEmail) return null;

    const html = generateAppointmentReminderEmail({ appointment, user, slot: appointment.slot });

    return exports.sendEmail({
      to: toEmail,
      subject: "Appointment Reminder - Tomorrow - MD's Homoeopathy",
      html,
      emailType: 'appointment_reminder',
      userId: user._id || appointment.user,
      appointmentId: appointment._id,
    });
  } catch (error) {
    console.error('[EmailService.sendAppointmentReminder Error]:', error.message);
    return null;
  }
};

/**
 * Send Contact Form Emails (Admin notification + User acknowledgement)
 * @param {Object} formData - { name, email, phone, message }
 * @returns {Promise<Object>} { adminEmailResult, userEmailResult }
 */
exports.sendContactFormEmails = async (formData = {}) => {
  const results = { adminEmailResult: null, userEmailResult: null };

  try {
    const adminEmail = process.env.ADMIN_EMAIL || 'drparthbhargava@mdshomoeopathy.com';
    const userEmail = formData.email;

    // A) Send Admin Notification
    if (adminEmail) {
      const adminHtml = generateContactAdminEmail(formData);
      results.adminEmailResult = await exports.sendEmail({
        to: adminEmail,
        replyTo: userEmail || undefined,
        from: process.env.EMAIL_FROM || process.env.EMAIL_USER,
        subject: `New Contact Form Submission - ${formData.name || 'Visitor'}`,
        html: adminHtml,
        emailType: 'contact_form_admin',
      });
    }

    // B) Send User Acknowledgement (if valid email provided)
    if (userEmail && userEmail.includes('@')) {
      const userHtml = generateContactUserEmail(formData);
      results.userEmailResult = await exports.sendEmail({
        to: userEmail,
        subject: "Your message has been received - MD's Homoeopathy",
        html: userHtml,
        emailType: 'contact_form_user',
      });
    }
  } catch (err) {
    console.error('[EmailService.sendContactFormEmails Error]:', err.message);
  }

  return results;
};

/**
 * Backward compatibility alias for single contact form email
 */
exports.sendContactFormEmail = async (formData) => {
  return exports.sendContactFormEmails(formData);
};

/**
 * Send Customer & Admin Product Order Emails
 * @param {Object} order - Populated Order document
 * @returns {Promise<Object>} { userEmailResult, adminEmailResult }
 */
exports.sendOrderEmails = async (order = {}) => {
  const results = { userEmailResult: null, adminEmailResult: null };

  try {
    const customerEmail = order.customer_email;
    const adminEmail = process.env.ADMIN_EMAIL || 'drparthbhargava@mdshomoeopathy.com';
    const orderNumber = order.order_number || String(order._id);

    // A) Customer Email
    if (customerEmail && customerEmail.includes('@')) {
      const customerHtml = generateOrderUserEmail({ order });
      results.userEmailResult = await exports.sendEmail({
        to: customerEmail,
        subject: `Order Confirmed - ${orderNumber}`,
        html: customerHtml,
        emailType: 'order_user',
        userId: order.user,
        orderId: order._id,
      });
    } else {
      console.log('[EmailService] No customer email available for order confirmation:', order._id);
    }

    // B) Admin Email
    if (adminEmail && adminEmail.includes('@')) {
      const adminHtml = generateOrderAdminEmail({ order });
      results.adminEmailResult = await exports.sendEmail({
        to: adminEmail,
        subject: `New Product Order - ${orderNumber}`,
        html: adminHtml,
        emailType: 'order_admin',
        userId: order.user,
        orderId: order._id,
      });
    }
  } catch (err) {
    console.error('[EmailService.sendOrderEmails Error]:', err.message);
  }

  return results;
};

/**
 * Get Email History for a user
 * @param {String} userId
 * @param {Object} filters
 */
exports.getEmailHistory = async (userId, filters = {}) => {
  const query = { user: userId };

  if (filters.status) query.status = filters.status;
  if (filters.email_type) query.email_type = filters.email_type;

  const page = parseInt(filters.page, 10) || 1;
  const limit = parseInt(filters.limit, 10) || 20;
  const skip = (page - 1) * limit;

  const emails = await Email.find(query)
    .sort({ created_at: -1 })
    .skip(skip)
    .limit(limit);

  const total = await Email.countDocuments(query);

  return {
    data: emails,
    pagination: {
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
    },
  };
};
