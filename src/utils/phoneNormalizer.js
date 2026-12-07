/**
 * Normalizes phone numbers into Meta WhatsApp Cloud API E.164 digits format (without leading '+'),
 * e.g. '9876543210', '09876543210', or '+91 98765-43210' -> '919876543210'.
 */
function normalizeWhatsAppPhone(rawPhone, defaultCountryCode = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || '91') {
  if (rawPhone === undefined || rawPhone === null) {
    return { valid: false, normalized: null, reason: 'empty_phone' };
  }

  const trimmed = String(rawPhone).trim();
  if (!trimmed) {
    return { valid: false, normalized: null, reason: 'empty_phone' };
  }

  const cc = String(defaultCountryCode || '91').replace(/\D/g, '') || '91';
  let digits = trimmed.replace(/[\s\-().]/g, '');

  const hadPlus = digits.startsWith('+');
  if (hadPlus) {
    digits = digits.slice(1);
  } else if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }

  if (!/^\d+$/.test(digits)) {
    return { valid: false, normalized: null, reason: 'invalid_characters' };
  }

  // Standard 10-digit Indian mobile number
  if (!hadPlus && digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
    digits = `${cc}${digits}`;
  } else if (!hadPlus && digits.length === 11 && /^0[6-9]\d{9}$/.test(digits)) {
    // 0-prefixed Indian mobile number
    digits = `${cc}${digits.slice(1)}`;
  } else if (digits.length === 12 && digits.startsWith(cc) && /^[6-9]\d{9}$/.test(digits.slice(cc.length))) {
    // Already cc + 10-digit Indian mobile
  } else if (digits.length === 10 && !hadPlus && cc !== '91') {
    digits = `${cc}${digits}`;
  }

  // Reject obviously invalid numbers (all same digits, too short, too long, leading zero)
  if (digits.length < 10 || digits.length > 15 || digits.startsWith('0')) {
    return { valid: false, normalized: null, reason: 'invalid_length_or_prefix' };
  }

  // If using default Indian CC without '+', reject 10-digit numbers that don't have country code and aren't [6-9]...
  if (digits.length === 10) {
    return { valid: false, normalized: null, reason: 'missing_country_code' };
  }

  const localDigits = digits.startsWith(cc) && digits.length > cc.length ? digits.slice(cc.length) : digits;
  if (/^(\d)\1+$/.test(digits) || /^(\d)\1+$/.test(localDigits)) {
    return { valid: false, normalized: null, reason: 'repeated_digits' };
  }

  return { valid: true, normalized: digits };
}

module.exports = {
  normalizeWhatsAppPhone,
};
