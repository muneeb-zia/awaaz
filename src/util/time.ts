/** Pakistan Standard Time is UTC+5 with no daylight saving, so a fixed offset is exact. */
export const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;

export type Period = "today" | "yesterday" | "this_week" | "this_month" | "last_7_days" | "last_30_days";

/** Start of the PKT calendar day containing `date`, returned as a UTC Date. */
export function startOfDayPkt(date: Date): Date {
  const local = new Date(date.getTime() + PKT_OFFSET_MS);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - PKT_OFFSET_MS);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

/** [from, to) range in UTC for a named period in Pakistan time. Weeks start on Monday. */
export function periodRange(period: Period, now: Date): { from: Date; to: Date } {
  const today = startOfDayPkt(now);
  const tomorrow = addDays(today, 1);
  switch (period) {
    case "today":
      return { from: today, to: tomorrow };
    case "yesterday":
      return { from: addDays(today, -1), to: today };
    case "last_7_days":
      return { from: addDays(today, -6), to: tomorrow };
    case "last_30_days":
      return { from: addDays(today, -29), to: tomorrow };
    case "this_week": {
      const local = new Date(today.getTime() + PKT_OFFSET_MS);
      const dow = (local.getUTCDay() + 6) % 7; // Monday = 0
      return { from: addDays(today, -dow), to: tomorrow };
    }
    case "this_month": {
      const local = new Date(today.getTime() + PKT_OFFSET_MS);
      const first = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - PKT_OFFSET_MS);
      return { from: first, to: tomorrow };
    }
  }
}

/** "2026-11-22 (Sunday) 14:05" in Pakistan time — given to the language model as "now". */
export function describeNowPkt(now: Date): string {
  const local = new Date(now.getTime() + PKT_OFFSET_MS);
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const iso = local.toISOString();
  return `${iso.slice(0, 10)} (${days[local.getUTCDay()]}) ${iso.slice(11, 16)} Pakistan time`;
}
