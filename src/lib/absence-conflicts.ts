import "server-only";
import { and, asc, eq, gte, lte } from "drizzle-orm";
import { bookingTimes, occupiesTime } from "./booking";
import { bookingParts, COURSE_MAX_OFFSET } from "./course-parts";
import { db } from "./db";
import { bookings, lessonTypes } from "./db/schema";
import { addDays, minutesSinceMidnight, zurichDay, zurichTime, zurichToInstant } from "./time";

/**
 * Termine, die in eine eben eingetragene Abwesenheit fallen.
 *
 * Die Abwesenheit sperrt nur neue Buchungen; was schon gebucht ist, bleibt
 * stehen und muss im Kalender abgesagt oder verschoben werden. Ohne
 * Hinweis fiel das niemandem auf, bis die Kundschaft am Treffpunkt stand.
 * Gesperrt wird das Eintragen trotzdem nicht — eine Krankmeldung muss sich
 * immer erfassen lassen.
 */
export type AbsenceConflict = {
  /** Erste Buchung des Termins, für den Link in den Kalender. */
  bookingId: string;
  day: string;
  time: string;
  lessonName: string;
  /** Einzellektion: Name der Kundschaft. Kurs: null, dafür `participants`. */
  customerName: string | null;
  participants: number;
  /** Betroffene Kurstage (1, 2, 3 …); leer bei einem Termin an nur einem Tag. */
  courseDays: number[];
  /** Noch nicht per Mail bestätigt (verfällt womöglich von selbst). */
  pending: boolean;
};

export async function bookingsDuringAbsence(input: {
  staffId: string;
  days: string[];
  from: string;
  to: string;
  /** Abwesenheit nur für ein Angebot; leer = alle. */
  lessonTypeId?: string | null;
}): Promise<AbsenceConflict[]> {
  if (input.days.length === 0) return [];
  const sorted = [...input.days].sort();
  const daySet = new Set(sorted);
  const start = minutesSinceMidnight(input.from);
  const end = minutesSinceMidnight(input.to);

  const rows = await db
    .select({
      id: bookings.id,
      status: bookings.status,
      ...bookingTimes,
      lessonTypeId: bookings.lessonTypeId,
      customerName: bookings.customerName,
      lessonName: lessonTypes.name,
      capacity: lessonTypes.capacity,
    })
    .from(bookings)
    .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
    .where(
      and(
        eq(bookings.staffId, input.staffId),
        occupiesTime(),
        // Auch Kurse, die früher beginnen und hier noch einen Kurstag haben.
        gte(bookings.startsAt, zurichToInstant(addDays(sorted[0], -COURSE_MAX_OFFSET), "00:00")),
        lte(bookings.startsAt, zurichToInstant(sorted[sorted.length - 1], "23:59")),
        input.lessonTypeId ? eq(bookings.lessonTypeId, input.lessonTypeId) : undefined,
      ),
    )
    .orderBy(asc(bookings.startsAt));

  const now = new Date();

  // Ein Kurs erscheint einmal, mit der Zahl der Angemeldeten.
  const byTerm = new Map<string, AbsenceConflict>();
  for (const row of rows) {
    const parts = bookingParts(row);
    // Vorbei ist vorbei — aber je Kurstag: am 3. Abend eines laufenden
    // Kurses steht die Gruppe sonst vor verschlossener Tür.
    const hit = parts.flatMap((part, index) =>
      part.endsAt > now &&
      daySet.has(part.day) &&
      minutesSinceMidnight(part.time) < end &&
      minutesSinceMidnight(part.endTime) > start
        ? [index + 1]
        : [],
    );
    if (hit.length === 0) continue;
    const course = (row.capacity ?? 1) > 1;
    const key = course ? `${row.lessonTypeId}|${row.startsAt.toISOString()}` : row.id;
    const existing = byTerm.get(key);
    if (existing) {
      existing.participants += 1;
      existing.pending &&= row.status === "angefragt";
      continue;
    }
    byTerm.set(key, {
      bookingId: row.id,
      day: zurichDay(row.startsAt),
      time: zurichTime(row.startsAt),
      lessonName: row.lessonName ?? "Termin",
      customerName: course ? null : row.customerName,
      participants: 1,
      courseDays: parts.length > 1 ? hit : [],
      pending: row.status === "angefragt",
    });
  }
  return [...byTerm.values()];
}

