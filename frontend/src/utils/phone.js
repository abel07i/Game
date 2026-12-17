export const ETHIOPIA_PHONE_RE = /^0[79]\d{8}$/;

/**
 * Formats & limits user input to Ethiopia's 10-digit mobile format (09XXXXXXXX or 07XXXXXXXX).
 * Also gracefully normalizes pasted +251 / 251 / 00251 international numbers into 0 + 9 digits.
 */
export function formatEthiopianPhoneInput(raw) {
  if (typeof raw !== 'string') return '';
  const compact = raw.replace(/[\s\-()]/g, '');

  if (compact.startsWith('+251')) {
    return ('0' + compact.slice(4).replace(/\D/g, '')).slice(0, 10);
  }
  if (compact.startsWith('00251')) {
    return ('0' + compact.slice(5).replace(/\D/g, '')).slice(0, 10);
  }
  if (compact.startsWith('251') && (compact[3] === '9' || compact[3] === '7')) {
    return ('0' + compact.slice(3).replace(/\D/g, '')).slice(0, 10);
  }

  return compact.replace(/\D/g, '').slice(0, 10);
}

/**
 * Validates Ethiopia's two mobile telecoms:
 * - Ethio Telecom: 09XXXXXXXX (10 digits)
 * - Safaricom:     07XXXXXXXX (10 digits)
 */
export function validateEthiopianPhone(raw, lang = 'en') {
  const normalized = formatEthiopianPhoneInput(raw);
  const valid = ETHIOPIA_PHONE_RE.test(normalized);
  const telecom = normalized.startsWith('09')
    ? 'Ethio Telecom'
    : normalized.startsWith('07')
      ? 'Safaricom'
      : null;

  if (!valid) {
    return {
      valid: false,
      normalized,
      telecom,
      error: lang === 'am'
        ? 'እባክዎ ትክክለኛ ባለ 10 አሃዝ የኢትዮጵያ ስልክ ቁጥር ያስገቡ (ኢትዮ ቴሌኮም 09XXXXXXXX ወይም ሳፋሪኮም 07XXXXXXXX)'
        : 'Please enter a valid 10-digit Ethiopian number (Ethio Telecom 09XXXXXXXX or Safaricom 07XXXXXXXX)'
    };
  }

  return { valid: true, normalized, telecom, error: null };
}
