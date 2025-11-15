/**
 * Phone Number Utilities
 * Normalizes phone numbers to E.164 format for international storage
 */

/**
 * Sanitizes a phone number by removing all spaces and punctuation
 */
export function sanitizePhoneNumber(phone: string): string {
  if (!phone) return '';
  // Remove all spaces, dashes, parentheses, and other punctuation
  return phone.replace(/[\s\-\(\)\.\+]/g, '');
}

/**
 * Normalizes a phone number to E.164 format
 * @param phoneCode - Country dial code (e.g., "234", "44", "1")
 * @param localNumber - Local phone number (may contain spaces, dashes, etc.)
 * @returns E.164 formatted phone number (e.g., "+2348123456789")
 */
export function normalizeToE164(phoneCode: string, localNumber: string): string | null {
  if (!phoneCode || !localNumber) {
    return null;
  }

  const sanitized = sanitizePhoneNumber(localNumber);
  
  // Must have at least 8 digits
  if (sanitized.length < 8) {
    return null;
  }

  // Remove leading zero if present (common in international formats)
  const cleaned = sanitized.replace(/^0+/, '');

  // Combine: +{phoneCode}{cleanedNumber}
  return `+${phoneCode}${cleaned}`;
}

/**
 * Parses an E.164 phone number to extract country code and local number
 * @param e164Phone - E.164 formatted phone (e.g., "+2348123456789")
 * @returns Object with phoneCode and localNumber, or null if invalid
 */
export function parseE164(e164Phone: string | null | undefined): { phoneCode: string; localNumber: string } | null {
  if (!e164Phone) return null;
  
  // Remove leading +
  const withoutPlus = e164Phone.startsWith('+') ? e164Phone.slice(1) : e164Phone;
  
  // Try to match against known country codes (longest first to avoid mismatches)
  // This is a simplified parser - for production, use a proper library if needed
  const countryCodes = ['234', '233', '254', '27', '91', '44', '1', '971', '49', '33', '86'];
  
  for (const code of countryCodes.sort((a, b) => b.length - a.length)) {
    if (withoutPlus.startsWith(code)) {
      return {
        phoneCode: code,
        localNumber: withoutPlus.slice(code.length),
      };
    }
  }
  
  // Fallback: assume first 1-3 digits are country code (not ideal but better than nothing)
  if (withoutPlus.length >= 8) {
    // Try 3-digit code first
    const code3 = withoutPlus.slice(0, 3);
    const rest3 = withoutPlus.slice(3);
    if (rest3.length >= 7) {
      return { phoneCode: code3, localNumber: rest3 };
    }
    // Try 2-digit code
    const code2 = withoutPlus.slice(0, 2);
    const rest2 = withoutPlus.slice(2);
    if (rest2.length >= 8) {
      return { phoneCode: code2, localNumber: rest2 };
    }
    // Try 1-digit code (US/Canada)
    const code1 = withoutPlus.slice(0, 1);
    const rest1 = withoutPlus.slice(1);
    if (rest1.length >= 9) {
      return { phoneCode: code1, localNumber: rest1 };
    }
  }
  
  return null;
}

/**
 * Validates that a phone number has the minimum required digits
 */
export function validatePhoneNumber(phoneCode: string, localNumber: string): boolean {
  if (!phoneCode || !localNumber) {
    return false;
  }
  
  const sanitized = sanitizePhoneNumber(localNumber);
  return sanitized.length >= 8;
}

