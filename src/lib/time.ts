export const ZONE = "Europe/Zurich";

// Genau ein Formatter für das ganze Modul. Ein `new Intl.DateTimeFormat` pro
// Aufruf (etwa in einer Schleife über Tage und Buchungen) belegt jedes Mal
// nativen ICU-Speicher, den V8 nicht mitzählt und deshalb kaum aufräumt —
// das hat im Betrieb einmal den Server-RAM gefüllt. Für Zürcher Zeiten
// darum immer zurichDay/zurichTime/zurichToInstant verwenden.
const PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

/** Fragt den Formatter — genau, aber teuer (siehe offsetMinutes). */
function formattedParts(instant: Date) {
  const parts = PARTS.formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    // Mitternacht liefert in manchen Umgebungen "24" statt "00".
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

const HOUR_MS = 3_600_000;
/** Obergrenze für den Zwischenspeicher: gut ein Jahr in Stunden. */
const MAX_CACHED_HOURS = 10_000;
const offsetByHour = new Map<number, number>();

/**
 * Verschiebung Zürich→UTC in Minuten, für den gegebenen Zeitpunkt.
 *
 * Eine Terminsuche braucht sie tausendfach, und jeder Aufruf des Formatters
 * kostet ein Vielfaches der übrigen Rechnung — zusammen war das fast die
 * ganze Rechenzeit der Buchungsseite. Umgestellt wird die Uhr nur zur
 * vollen UTC-Stunde, darum genügt ein Wert pro Stunde. Die Grenze hält den
 * Speicher klein, auch wenn jemand beliebige Daten abfragt.
 */
function offsetMinutes(instant: Date): number {
  const hour = Math.floor(instant.getTime() / HOUR_MS);
  const cached = offsetByHour.get(hour);
  if (cached !== undefined) return cached;

  const start = new Date(hour * HOUR_MS);
  const p = formattedParts(start);
  const offset = (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - start.getTime()) / 60_000;
  if (offsetByHour.size >= MAX_CACHED_HOURS) offsetByHour.clear();
  offsetByHour.set(hour, offset);
  return offset;
}

/** Liest die Wanduhrzeit eines Zeitpunkts in Zürich aus. */
function zonedParts(instant: Date) {
  const local = new Date(instant.getTime() + offsetMinutes(instant) * 60_000);
  return {
    year: local.getUTCFullYear(),
    month: local.getUTCMonth() + 1,
    day: local.getUTCDate(),
    hour: local.getUTCHours(),
    minute: local.getUTCMinutes(),
  };
}

/**
 * Wandelt eine Schweizer Wanduhrzeit in den echten Zeitpunkt um.
 * Zwei Durchläufe, weil die Verschiebung selbst vom Datum abhängt —
 * sonst läge jeder Termin rund um die Zeitumstellung eine Stunde daneben.
 */
export function zurichToInstant(day: string, timeOfDay: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  const [hour, minute] = timeOfDay.split(":").map(Number);
  const naive = Date.UTC(year, month - 1, date, hour, minute, 0);

  let guess = new Date(naive - offsetMinutes(new Date(naive)) * 60_000);
  guess = new Date(naive - offsetMinutes(guess) * 60_000);
  return guess;
}

/** Datum eines Zeitpunkts in Zürich, als "2026-09-22". */
export function zurichDay(instant: Date): string {
  const p = zonedParts(instant);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** Uhrzeit eines Zeitpunkts in Zürich, als "14:00". */
export function zurichTime(instant: Date): string {
  const p = zonedParts(instant);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/**
 * Ein echtes Kalenderdatum? "2027-02-30" passt ins Muster, gibt es aber
 * nicht — die Datenbank bricht damit ab, statt einfach nichts zu finden.
 */
export function isCalendarDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

/** Eine echte Uhrzeit "HH:MM", von 00:00 bis 23:59. */
export function isClockTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/**
 * So steht "den ganzen Tag" in einer Abwesenheit. Bis 23:59, weil eine
 * Uhrzeit 24:00 in Formularen und Anzeigen nicht vorkommt.
 */
export const WHOLE_DAY = { from: "00:00", to: "23:59" } as const;

/** "08:00–12:00" oder "Ganzer Tag", aus den gespeicherten Zeiten. */
export function formatTimeSpan(from: string, to: string, dash = "–"): string {
  const [start, end] = [from.slice(0, 5), to.slice(0, 5)];
  return start === WHOLE_DAY.from && end === WHOLE_DAY.to ? "Ganzer Tag" : `${start}${dash}${end}`;
}

/** Wochentag in Zürich, 0 = Sonntag. */
export function zurichWeekday(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date)).getUTCDay();
}

export function addDays(day: string, count: number): string {
  const [year, month, date] = day.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, date + count));
  return next.toISOString().slice(0, 10);
}

/** Anzahl Tage zwischen zwei "YYYY-MM-DD"-Daten, `to` minus `from`. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

export function minutesSinceMidnight(timeOfDay: string): number {
  const [hour, minute] = timeOfDay.split(":").map(Number);
  return hour * 60 + minute;
}

export function fromMinutes(total: number): string {
  const hour = Math.floor(total / 60);
  const minute = total % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

const WEEKDAY_LONG = [
  "Sonntag",
  "Montag",
  "Dienstag",
  "Mittwoch",
  "Donnerstag",
  "Freitag",
  "Samstag",
];
const WEEKDAY_SHORT = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
const MONTHS = [
  "Januar",
  "Februar",
  "März",
  "April",
  "Mai",
  "Juni",
  "Juli",
  "August",
  "September",
  "Oktober",
  "November",
  "Dezember",
];

export function weekdayName(weekday: number, short = false): string {
  return short ? WEEKDAY_SHORT[weekday] : WEEKDAY_LONG[weekday];
}

/** Monatsname zu einer Zahl von 1 bis 12. */
export function monthName(month: number): string {
  return MONTHS[month - 1] ?? "";
}

/** "Dienstag, 22. September 2026" */
export function formatDayLong(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  const weekday = zurichWeekday(day);
  // Geschütztes Leerzeichen zwischen Tag und Monat: "30. September" bleibt
  // beisammen, umgebrochen wird höchstens nach dem Wochentag.
  return `${WEEKDAY_LONG[weekday]}, ${date}.\u00a0${MONTHS[month - 1]} ${year}`;
}

/** "22. September 2026", ohne Wochentag. */
export function formatDate(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return `${date}.\u00a0${MONTHS[month - 1]} ${year}`;
}

/** "Di, 22. Sep." */
export function formatDayShort(day: string): string {
  const [, month, date] = day.split("-").map(Number);
  const weekday = zurichWeekday(day);
  return `${WEEKDAY_SHORT[weekday]}, ${date}.\u00a0${MONTHS[month - 1].slice(0, 3)}.`;
}

export function todayInZurich(): string {
  return zurichDay(new Date());
}

/** Rappen als Schweizer Betrag, z. B. 9500 → "95.00". */
export function formatPrice(rappen: number): string {
  return (rappen / 100).toFixed(2);
}

/**
 * Preis für die Kundschaft, wie er in der Schweiz auf jedem Preisschild
 * steht: "90.–" für ganze Franken, sonst "29.50". Buchhaltung, Export und
 * Mails bleiben bei formatPrice mit zwei Stellen.
 */
export function formatChf(rappen: number): string {
  return rappen % 100 === 0 ? `${rappen / 100}.–` : formatPrice(rappen);
}
