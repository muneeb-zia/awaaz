/** Money is stored as integer paisa (1 rupee = 100 paisa) to avoid floating-point errors. */

export function rupeesToPaisa(rupees: number): number {
  if (!Number.isFinite(rupees)) throw new Error(`Invalid amount: ${rupees}`);
  return Math.round(rupees * 100);
}

export function paisaToRupees(paisa: number): number {
  return paisa / 100;
}

/** "Rs 12,500" or "Rs 12,500.50" using Pakistani digit grouping (lakh / crore). */
export function formatRupees(paisa: number): string {
  const negative = paisa < 0;
  const abs = Math.abs(paisa);
  const whole = Math.floor(abs / 100);
  const fraction = abs % 100;
  const grouped = groupIndian(String(whole));
  const text = fraction ? `${grouped}.${String(fraction).padStart(2, "0")}` : grouped;
  return `${negative ? "-" : ""}Rs ${text}`;
}

function groupIndian(digits: string): string {
  if (digits.length <= 3) return digits;
  const last3 = digits.slice(-3);
  let rest = digits.slice(0, -3);
  const parts: string[] = [];
  while (rest.length > 2) {
    parts.unshift(rest.slice(-2));
    rest = rest.slice(0, -2);
  }
  if (rest) parts.unshift(rest);
  return `${parts.join(",")},${last3}`;
}
