import "server-only";
import { and, asc, eq, gte, isNull, lt, lte } from "drizzle-orm";
import { bookingTimes, isConfirmed } from "./booking";
import { bookingParts, COURSE_MAX_OFFSET } from "./course-parts";
import { db } from "./db";
import { bookings, lessonTypes, studentEntries } from "./db/schema";
import { normalise } from "./intervals";
import { NOTHILFE_SLUG } from "./nothilfe";
import { addDays, fromMinutes, minutesSinceMidnight, zurichToInstant } from "./time";

/**
 * Das Wochenblatt nach Art. 15 der Fahrlehrerverordnung: erteilter praktischer
 * und theoretischer Unterricht pro Tag und Woche, in Minuten. Es wird nicht
 * geführt, sondern aus Kalender und Ausbildungskarten berechnet, damit es
 * nie von ihnen abweicht. Namen der Fahrschüler braucht es dafür keine, darum
 * bleibt es auch nach dem Löschen der Kundendaten vollständig.
 */

/** Art. 14: höchstens so viel praktischer Unterricht an einem Tag, im Schnitt höchstens neun Stunden. */
export const DAY_MAX_MINUTES = 11 * 60;
export const DAY_AVERAGE_MINUTES = 9 * 60;

export type SheetDay = {
  day: string;
  practice: number;
  theory: number;
  /** Unterrichtszeiten in Reihenfolge; direkt anschliessende sind zusammengefasst. */
  times: { kind: "praxis" | "theorie"; from: string; to: string }[];
};

/** Alle Tage von `from` bis `to`, auch die ohne Unterricht. Nur was schon vorbei ist. */
export async function readTeachingDays(staffId: string, from: string, to: string): Promise<SheetDay[]> {
  const now = new Date();
  const [booked, entered] = await Promise.all([
    db
      .select({ ...bookingTimes, capacity: lessonTypes.capacity, slug: lessonTypes.slug })
      .from(bookings)
      .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
      .where(
        and(
          eq(bookings.staffId, staffId),
          isConfirmed(),
          isNull(bookings.noShowAt),
          // Früher beginnen: ein Kurs von letzter Woche kann diese Woche weitergehen.
          gte(bookings.startsAt, zurichToInstant(addDays(from, -COURSE_MAX_OFFSET), "00:00")),
          lt(bookings.startsAt, zurichToInstant(addDays(to, 1), "00:00")),
        ),
      ),
    db
      .select({
        kind: studentEntries.kind,
        day: studentEntries.day,
        startTime: studentEntries.startTime,
        endTime: studentEntries.endTime,
      })
      .from(studentEntries)
      .where(and(eq(studentEntries.staffId, staffId), gte(studentEntries.day, from), lte(studentEntries.day, to)))
      .orderBy(asc(studentEntries.day)),
  ]);

  const lessons = [
    ...booked
      // Nothilfe ist kein Fahrunterricht (wie auf der Ausbildungskarte).
      .filter((row) => row.slug !== NOTHILFE_SLUG)
      .flatMap((row) =>
        bookingParts(row)
          .filter((part) => part.endsAt <= now)
          .map((part) => ({
            kind: (row.capacity ?? 1) > 1 ? ("theorie" as const) : ("praxis" as const),
            day: part.day,
            start: minutesSinceMidnight(part.time),
            end: minutesSinceMidnight(part.endTime),
          })),
      ),
    ...entered.flatMap((entry) =>
      (entry.kind === "praxis" || entry.kind === "theorie") && entry.startTime && entry.endTime
        ? [
            {
              kind: entry.kind,
              day: entry.day,
              start: minutesSinceMidnight(entry.startTime),
              end: minutesSinceMidnight(entry.endTime),
            },
          ]
        : [],
    ),
  ];

  const days: SheetDay[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    // Zusammenfassen statt aufsummieren: ein Kurs mit zwölf Angemeldeten hat
    // zwölf Buchungen, unterrichtet wurde aber nur einmal.
    const merged = (["praxis", "theorie"] as const).map((kind) => ({
      kind,
      blocks: normalise(lessons.filter((lesson) => lesson.day === day && lesson.kind === kind)),
    }));
    const [practice, theory] = merged.map(({ blocks }) =>
      blocks.reduce((sum, block) => sum + block.end - block.start, 0),
    );
    days.push({
      day,
      practice,
      theory,
      times: merged
        .flatMap(({ kind, blocks }) =>
          blocks.map((block) => ({ kind, from: fromMinutes(block.start), to: fromMinutes(block.end) })),
        )
        .sort((a, b) => a.from.localeCompare(b.from)),
    });
  }
  return days;
}
