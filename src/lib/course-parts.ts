import { occurrences, type RuleFrequency } from "./availability-rules";
import { addDays, daysBetween, formatDate, minutesSinceMidnight, zurichDay, zurichTime, zurichToInstant } from "./time";

/**
 * Kurse über mehrere Tage — die eine Stelle, die weiss, wie die Kurstage
 * gespeichert sind. Alles andere arbeitet mit `SlotPart[]`: der erste Eintrag
 * ist der 1. Kurstag, ein Kurs an einem Tag hat genau einen.
 *
 * Gespeichert wird der Abstand zum 1. Kurstag samt Zürcher Uhrzeit, kein
 * fertiger Zeitpunkt: so bleibt "18:00" über die Zeitumstellung hinweg 18:00,
 * und wird der Kurs verschoben, ziehen die weiteren Tage von selbst mit.
 *
 * Ohne "server-only", weil das Eingabeformular dieselben Prüfungen braucht.
 */

/** Ein weiterer Kurstag (2, 3, 4 …), so viele Tage nach dem ersten. */
export type CourseDay = { offset: number; start: string; end: string };

/** Ein Kurstag mit Datum. */
export type SlotPart = { day: string; time: string; endTime: string; startsAt: Date; endsAt: Date };

/** So weit nach dem ersten darf der letzte Kurstag liegen. */
export const COURSE_MAX_OFFSET = 35;
/** Mehr Kurstage lassen sich nicht eintragen. */
export const COURSE_MAX_DAYS = 6;

// --- Lesen und Schreiben -------------------------------------------------

type SessionRow = {
  furtherDays: CourseDay[];
  secondDayOffset: number | null;
  secondStartTime: string | null;
  secondEndTime: string | null;
};

type BookingRow = {
  startsAt: Date;
  endsAt: Date;
  furtherDays: CourseDay[];
  secondStartsAt: Date | null;
  secondEndsAt: Date | null;
};

/**
 * Welche Angabe gilt. Die Spalten second_* führen den 2. Kurstag noch doppelt,
 * damit sich nach einem Update auf die vorherige Version zurückgehen lässt.
 * Die kennt nur sie — weichen beide voneinander ab, hat zuletzt die alte
 * Version geschrieben, und deren Angabe ist die neuere.
 */
function reconcile(second: CourseDay | null, further: CourseDay[]): CourseDay[] {
  if (!second) return [];
  const [first] = further;
  const same =
    first !== undefined &&
    first.offset === second.offset &&
    first.start === second.start &&
    first.end === second.end;
  return same ? further : [second];
}

/** Weitere Kurstage einer Serie oder eines einzelnen Kurstermins. */
export function sessionDays(row: SessionRow): CourseDay[] {
  const second =
    row.secondDayOffset && row.secondStartTime && row.secondEndTime
      ? { offset: row.secondDayOffset, start: row.secondStartTime.slice(0, 5), end: row.secondEndTime.slice(0, 5) }
      : null;
  return reconcile(second, row.furtherDays);
}

/** Weitere Kurstage einer Buchung. */
export function bookingDays(row: BookingRow): CourseDay[] {
  const second =
    row.secondStartsAt && row.secondEndsAt
      ? {
          offset: daysBetween(zurichDay(row.startsAt), zurichDay(row.secondStartsAt)),
          start: zurichTime(row.secondStartsAt),
          end: zurichTime(row.secondEndsAt),
        }
      : null;
  return reconcile(second, row.furtherDays);
}

/** Alle Kurstage aus dem 1. Kurstag und den Abständen der weiteren. */
export function partsOf(day: string, start: string, end: string, further: CourseDay[]): SlotPart[] {
  const part = (on: string, from: string, to: string): SlotPart => ({
    day: on,
    time: from.slice(0, 5),
    endTime: to.slice(0, 5),
    startsAt: zurichToInstant(on, from),
    endsAt: zurichToInstant(on, to),
  });
  return [part(day, start, end), ...further.map((next) => part(addDays(day, next.offset), next.start, next.end))];
}

/** Alle Kurstage einer Serie oder eines Kurstermins, der am Tag `day` beginnt. */
export function sessionParts(row: SessionRow & { startTime: string; endTime: string }, day: string): SlotPart[] {
  return partsOf(day, row.startTime, row.endTime, sessionDays(row));
}

/** Alle Tage einer Buchung, auch für einzelne Fahrstunden (dann genau einer). */
export function bookingParts(row: BookingRow): SlotPart[] {
  const first = singlePart(row.startsAt, row.endsAt);
  const further = bookingDays(row);
  return further.length === 0 ? [first] : [first, ...partsOf(first.day, first.time, first.endTime, further).slice(1)];
}

/** Ein Termin an nur einem Tag, aus Beginn und Ende. */
export function singlePart(startsAt: Date, endsAt: Date): SlotPart {
  return { day: zurichDay(startsAt), time: zurichTime(startsAt), endTime: zurichTime(endsAt), startsAt, endsAt };
}

/** Abstände der weiteren Kurstage, aus fertigen Kurstagen. */
export function furtherDaysOf(parts: SlotPart[]): CourseDay[] {
  const [first, ...further] = parts;
  return further.map((part) => ({
    offset: daysBetween(first.day, part.day),
    start: part.time,
    end: part.endTime,
  }));
}

/** Spaltenwerte für Serien und Kurstermine. Nur hierüber schreiben. */
export function sessionColumns(further: CourseDay[]) {
  const [second] = further;
  return {
    furtherDays: further,
    secondDayOffset: second?.offset ?? null,
    secondStartTime: second?.start ?? null,
    secondEndTime: second?.end ?? null,
  };
}

/** Spaltenwerte für Buchungen, samt Beginn und Ende. Nur hierüber schreiben. */
export function bookingColumns(parts: SlotPart[]) {
  const [first, second] = parts;
  return {
    startsAt: first.startsAt,
    endsAt: first.endsAt,
    furtherDays: furtherDaysOf(parts),
    secondStartsAt: second?.startsAt ?? null,
    secondEndsAt: second?.endsAt ?? null,
  };
}

// --- Rechnen und Anzeigen ------------------------------------------------

/** Ende des letzten Kurstags. */
export function lastEnd(parts: SlotPart[]): Date {
  return parts[parts.length - 1].endsAt;
}

/** Beginn des letzten Kurstags. */
export function lastStart(parts: SlotPart[]): Date {
  return parts[parts.length - 1].startsAt;
}

export function sameParts(a: SlotPart[], b: SlotPart[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (part, index) =>
        part.startsAt.getTime() === b[index].startsAt.getTime() &&
        part.endsAt.getTime() === b[index].endsAt.getTime(),
    )
  );
}

/** Überschneiden sich zwei Termine an irgendeinem ihrer Tage? `pauseMs` dazwischen. */
export function partsOverlap(
  a: { startsAt: Date; endsAt: Date }[],
  b: { startsAt: Date; endsAt: Date }[],
  pauseMs = 0,
): boolean {
  return a.some((one) =>
    b.some(
      (other) =>
        one.startsAt.getTime() < other.endsAt.getTime() + pauseMs &&
        one.endsAt.getTime() + pauseMs > other.startsAt.getTime(),
    ),
  );
}

/** "3. Kurstag", oder leer bei einem Termin an nur einem Tag. */
export function partLabel(index: number, count: number): string {
  return count > 1 ? `${index + 1}. Kurstag` : "";
}

/** Eine Zeile pro Kalendertag — für Kalender, Übersicht und Erinnerungen. */
export function expandByDay<T extends BookingRow>(
  rows: T[],
): (T & { part: SlotPart; partIndex: number; partCount: number })[] {
  return rows.flatMap((row) => {
    const parts = bookingParts(row);
    return parts.map((part, partIndex) => ({ ...row, part, partIndex, partCount: parts.length }));
  });
}

// --- Vorgaben für Kurse --------------------------------------------------

type CourseFormat = {
  /** Gilt für Kurse, die ab diesem Tag beginnen. */
  from: string;
  days: number;
  minutes: number;
  maxCapacity: number;
};

/**
 * Gesetzlich vorgeschriebene Kursformen. Bewusst im Code statt in den
 * Einstellungen: was in der Verordnung steht, soll niemand versehentlich
 * verstellen und danach einen Kurs verkaufen, den das Amt nicht anerkennt.
 *
 * VKU: Verordnung des ASTRA über den Kurs über Verkehrskunde (VKUV), Art. 6
 * und 7 — vier Blöcke zu zwei Stunden an vier Tagen, höchstens zwölf Personen.
 */
const COURSE_FORMATS: Record<string, CourseFormat> = {
  vku: { from: "2027-01-01", days: 4, minutes: 120, maxCapacity: 12 },
};

/** Vorgeschriebene Form für einen Kurs, der am Tag `day` beginnt; sonst null. */
export function courseFormat(slug: string, day: string): CourseFormat | null {
  const format = COURSE_FORMATS[slug];
  return format && day >= format.from ? format : null;
}

/** Höchstens so viele Plätze sind für dieses Angebot erlaubt; null = beliebig. */
export function maxCapacityFor(slug: string): number | null {
  return COURSE_FORMATS[slug]?.maxCapacity ?? null;
}

/** Was an den Kurstagen nicht stimmt, als Satz fürs Formular; null = in Ordnung. */
export function courseFormatError(slug: string, parts: SlotPart[]): string | null {
  for (const [index, part] of parts.entries()) {
    if (part.endTime <= part.time) {
      return parts.length > 1
        ? `${partLabel(index, parts.length)}: Das Ende muss nach dem Beginn liegen.`
        : "Das Ende muss nach dem Beginn liegen.";
    }
    if (index > 0 && part.day <= parts[index - 1].day) {
      return "Jeder Kurstag braucht ein eigenes Datum, der Reihe nach.";
    }
  }
  if (parts.length > COURSE_MAX_DAYS) return `Höchstens ${COURSE_MAX_DAYS} Kurstage.`;
  if (daysBetween(parts[0].day, parts[parts.length - 1].day) > COURSE_MAX_OFFSET) {
    return `Der letzte Kurstag darf höchstens ${COURSE_MAX_OFFSET} Tage nach dem ersten liegen.`;
  }

  const format = courseFormat(slug, parts[0].day);
  if (!format) return null;
  if (parts.length !== format.days) {
    return `Ab ${formatDate(format.from)} sind ${format.days} Kurstage vorgeschrieben.`;
  }
  const wrong = parts.findIndex(
    (part) => minutesSinceMidnight(part.endTime) - minutesSinceMidnight(part.time) !== format.minutes,
  );
  return wrong >= 0
    ? `${partLabel(wrong, parts.length)}: Vorgeschrieben sind genau ${format.minutes / 60} Stunden inklusive Pause.`
    : null;
}

/**
 * Fällt ein Durchlauf einer Serie auf einen Kurstag eines früheren? Ein Kurs
 * mit vier wöchentlichen Abenden, der jede Woche neu beginnt, stünde sich
 * selbst im Weg und würde nie angeboten.
 */
export function seriesOverlap(
  frequency: RuleFrequency,
  firstDay: string,
  start: string,
  end: string,
  further: CourseDay[],
): string | null {
  if (further.length === 0) return null;
  const first = partsOf(firstDay, start, end, further);
  const [, ...next] = occurrences(frequency, firstDay, addDays(firstDay, COURSE_MAX_OFFSET));
  const clash = next.find((day) => partsOverlap(first, partsOf(day, start, end, further)));
  return clash
    ? `Der nächste Kurs ab ${formatDate(clash)} fiele auf einen Kurstag des vorherigen. Wähle einen grösseren Abstand.`
    : null;
}
