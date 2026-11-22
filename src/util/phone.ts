/**
 * Normalise a phone number to the digits-only international form WhatsApp uses as `wa_id`
 * (e.g. "0300-1234567", "+92 300 1234567", "923001234567" → "923001234567").
 * Local Pakistani numbers starting with 0 get the 92 country code.
 */
export function normalizePhone(input: string, defaultCountryCode = "92"): string | null {
  let digits = input.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) digits = digits.slice(1);
  else if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0")) digits = defaultCountryCode + digits.slice(1);
  digits = digits.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return null;
  return digits;
}

/** Pakistani mobile numbers: 92 3xx xxxxxxx */
export function isPakistaniMobile(normalized: string): boolean {
  return /^923\d{9}$/.test(normalized);
}
