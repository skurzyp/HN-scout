// Every stored time is an instant (ms since epoch). Days and clock times are read from it in the
// Owner's current time zone, so a time zone change never skips or doubles a day (PRD section 5).

export type LocalTime = { date: string; hhmm: string; weekday: string };

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export function localTime(ms: number, timeZone: string): LocalTime {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(ms);
  const p = (type: Intl.DateTimeFormatPartTypes) => parts.find((x) => x.type === type)?.value ?? "";
  return {
    date: `${p("year")}-${p("month")}-${p("day")}`,
    hhmm: `${p("hour")}:${p("minute")}`,
    weekday: p("weekday"),
  };
}

export const localDate = (ms: number, timeZone: string) => localTime(ms, timeZone).date;

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const isHhmm = (s: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
