const notificationService = require('../../services/notificationService');
const emailService = require('../../services/emailService');
const whatsappService = require('../../services/whatsappService');

exports.sendContactMessage = async (req, res, next) => {
  try {
    const { name, email, phone, message, whatsappOptIn } = req.body;
    if (!name || !phone || !message) {
      const error = new Error('Name, phone, and message are required');
      error.statusCode = 400;
      throw error;
    }

    const cleanName = name.trim();
    const cleanPhone = phone.trim();
    const cleanEmail = email ? email.trim() : '';
    const cleanMessage = message.trim();
    const hasWhatsappOptIn = Boolean(whatsappOptIn);

    const contactMessage = await notificationService.sendContactNotification({
      name: cleanName,
      email: cleanEmail,
      phone: cleanPhone,
      message: cleanMessage,
    });

    // Send transactional emails to Admin and User asynchronously without blocking response
    emailService.sendContactFormEmails({
      name: cleanName,
      email: cleanEmail,
      phone: cleanPhone,
      message: cleanMessage,
      submittedAt: new Date(),
    }).catch((emailErr) => {
      console.error('[ContactController] Contact email dispatch error:', emailErr.message);
    });

    // Send customer-only WhatsApp acknowledgement asynchronously if consented
    (async () => {
      if (hasWhatsappOptIn) {
        await whatsappService.recordWhatsAppConsent({
          phone: cleanPhone,
          optIn: true,
          source: 'contact_form',
        });
      }
      await whatsappService.sendContactAcknowledgement({
        name: cleanName,
        phone: cleanPhone,
        whatsappOptIn: hasWhatsappOptIn,
      });
    })().catch((waErr) => {
      console.error('[ContactController] Contact WhatsApp dispatch error:', waErr.message);
    });

    res.status(201).json({ success: true, data: contactMessage });
  } catch (error) {
    next(error);
  }
};
