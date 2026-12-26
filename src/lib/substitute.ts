import "server-only";
import { and, asc, eq, gte, inArray, isNull, lte, ne } from "drizzle-orm";
import { bookingTimes, findSlots, occupiesTime } from "./booking";
import { lockCourseStaff } from "./course-cancel";
import { sessionSources } from "./course-dates";
import { sessionBlocker } from "./course-move";
import { bookingParts, COURSE_MAX_OFFSET, sessionColumns, sessionDays, type SlotPart } from "./course-parts";
import { db } from "./db";
import {
  availabilityExceptions,
  bookings,
  lessonTypes,
  staff,
  staffLessonTypes,
  type LessonType,
} from "./db/schema";
import { lockStaff, type Executor } from "./staff-lock";
import { addDays, minutesSinceMidnight, zurichDay, zurichTime, zurichToInstant } from "./time";

/**
 * Fällt jemand aus, muss jeder betroffene Termin eine Lösung bekommen:
 * Vertretung, Absage oder ein neues Datum. Hier steht, welche Termine es
 * sind, wer einspringen kann und wie die Übergabe läuft.
 */
export type AffectedTerm = {
  /** Erste Buchung; steht für den ganzen Termin. */
  id: string;
  lessonType: LessonType;
  startsAt: Date;
  parts: SlotPart[];
  /** Ein Kurs, der schon begonnen hat: lässt sich nicht als Ganzes übergeben. */
  started: boolean;
  /** Fällt in eine eingetragene Abwesenheit. */
  covered: boolean;
  participants: {
    id: string;
    name: string | null;
    phone: string | null;
    hasEmail: boolean;
    pending: boolean;
  }[];
};

export async function affectedTerms(input: {
  staffId: string;
  from: string;
  to: string;
  /** In einer Transaktion: deren Verbindung statt einer weiteren. */
  executor?: Executor;
}): Promise<{ terms: AffectedTerm[]; daysWithoutAbsence: string[] }> {
  const executor = input.executor ?? db;
  const [rows, absences] = await Promise.all([
    executor
      .select({
        id: bookings.id,
        status: bookings.status,
        ...bookingTimes,
        customerName: bookings.customerName,
        customerPhone: bookings.customerPhone,
        customerEmail: bookings.customerEmail,
        lessonType: lessonTypes,
      })
      .from(bookings)
      .innerJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
      .where(
        and(
          eq(bookings.staffId, input.staffId),
          occupiesTime(),
          // Auch Kurse, die früher beginnen und hier noch einen Kurstag haben.
          gte(bookings.startsAt, zurichToInstant(addDays(input.from, -COURSE_MAX_OFFSET), "00:00")),
          lte(bookings.startsAt, zurichToInstant(input.to, "23:59")),
        ),
      )
      .orderBy(asc(bookings.startsAt), asc(bookings.createdAt)),
    executor
      .select({
        day: availabilityExceptions.day,
        startTime: availabilityExceptions.startTime,
        endTime: availabilityExceptions.endTime,
      })
      .from(availabilityExceptions)
      .where(
        and(
          eq(availabilityExceptions.staffId, input.staffId),
          eq(availabilityExceptions.available, false),
          eq(availabilityExceptions.cancelledSession, false),
          isNull(availabilityExceptions.lessonTypeId),
          gte(availabilityExceptions.day, input.from),
          lte(availabilityExceptions.day, input.to),
        ),
      ),
  ]);

  const now = new Date();
  const terms = new Map<string, AffectedTerm>();
  for (const row of rows) {
    const parts = bookingParts(row);
    const hit = parts.filter((part) => part.endsAt > now && part.day >= input.from && part.day <= input.to);
    // Eine laufende Fahrstunde ist nicht mehr zu vertreten.
    const isCourse = row.lessonType.capacity > 1;
    if (hit.length === 0 || (!isCourse && row.startsAt <= now)) continue;

    const key = isCourse ? `${row.lessonType.id}|${row.startsAt.toISOString()}` : row.id;
    const term = terms.get(key) ?? {
      id: row.id,
      lessonType: row.lessonType,
      startsAt: row.startsAt,
      parts,
      started: row.startsAt <= now,
      covered: hit.some((part) =>
        absences.some(
          (absence) =>
            absence.day === part.day &&
            minutesSinceMidnight(part.time) < minutesSinceMidnight(absence.endTime) &&
            minutesSinceMidnight(part.endTime) > minutesSinceMidnight(absence.startTime),
        ),
      ),
      participants: [],
    };
    term.participants.push({
      id: row.id,
      name: row.customerName,
      phone: row.customerPhone,
      hasEmail: !!row.customerEmail,
      pending: row.status === "angefragt",
    });
    terms.set(key, term);
  }

  const daysWithoutAbsence: string[] = [];
  for (let day = input.from; day <= input.to; day = addDays(day, 1)) {
    if (!absences.some((absence) => absence.day === day)) daysWithoutAbsence.push(day);
  }
  return { terms: [...terms.values()], daysWithoutAbsence };
}

export type Substitute = {
  id: string;
  name: string;
  /** Hat Zeit, aber keine Verfügbarkeit dafür eingetragen. */
  outsideHours: boolean;
};

/**
 * Wer den Termin übernehmen kann: unterrichtet das Angebot und hat zu der
 * Zeit nichts anderes. Eigene Verfügbarkeit ist nicht Bedingung — wer
 * einspringt, tut das oft ausserhalb der üblichen Zeiten —, wird aber
 * angezeigt.
 */
export async function substitutesFor(term: AffectedTerm, fromStaffId: string): Promise<Substitute[]> {
  if (term.started) return [];
  const candidates = await db
    .select({ id: staff.id, name: staff.name })
    .from(staff)
    .innerJoin(staffLessonTypes, eq(staffLessonTypes.staffId, staff.id))
    .where(
      and(
        eq(staff.active, true),
        eq(staffLessonTypes.lessonTypeId, term.lessonType.id),
        ne(staff.id, fromStaffId),
      ),
    )
    .orderBy(asc(staff.name));

  const free: Substitute[] = [];
  for (const candidate of candidates) {
    if (await blockerFor(term, candidate.id, db)) continue;
    const offered =
      term.lessonType.capacity > 1 ||
      (
        await findSlots({
          lessonType: withBookedDuration(term),
          fromDay: zurichDay(term.startsAt),
          days: 1,
          staffId: candidate.id,
          onlyAt: term.startsAt,
          ignoreLeadTime: true,
        })
      ).length > 0;
    free.push({ ...candidate, outsideHours: !offered });
  }
  return free;
}

/** Gebucht ist die Dauer von damals, auch wenn das Angebot inzwischen kürzer oder länger dauert. */
function withBookedDuration({ lessonType, parts }: AffectedTerm): LessonType {
  const [first] = parts;
  return {
    ...lessonType,
    durationMinutes: Math.round((first.endsAt.getTime() - first.startsAt.getTime()) / 60_000),
  };
}

async function blockerFor(term: AffectedTerm, staffId: string, executor: Executor): Promise<string | null> {
  const day = zurichDay(term.startsAt);
  const time = zurichTime(term.startsAt);
  const isCourse = term.lessonType.capacity > 1;
  if (isCourse) {
    // Gibt die Person denselben Kurs schon selbst, hätte sie danach zwei
    // Gruppen gleichzeitig.
    const { dates, rules } = await sessionSources(term.lessonType.id, day, time, executor);
    const [own] = await executor
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(
          eq(bookings.staffId, staffId),
          eq(bookings.lessonTypeId, term.lessonType.id),
          eq(bookings.startsAt, term.startsAt),
          occupiesTime(),
        ),
      )
      .limit(1);
    if (own || [...dates, ...rules].some((source) => source.staffId === staffId)) {
      return "Diese Person gibt zur selben Zeit schon denselben Kurs.";
    }
  }
  return sessionBlocker(
    {
      lessonTypeId: term.lessonType.id,
      bufferMinutes: term.lessonType.bufferMinutes,
      staffId,
      parts: term.parts,
      ownSession: { day, time },
      ownBookingIds: [],
      group: isCourse,
    },
    executor,
  );
}

/**
 * Übergibt einen Termin (bei einem Kurs samt allen Anmeldungen und dem
 * Kurstermin unter Verfügbarkeit) an jemand anders. Geprüft wird nochmals
 * unter der Sperre, unter der auch gebucht wird.
 */
export async function handOverTerm(
  term: AffectedTerm,
  fromStaffId: string,
  toStaffId: string,
): Promise<{ references: string[] } | { error: string }> {
  return db.transaction(async (tx) => {
    const isCourse = term.lessonType.capacity > 1;
    if (isCourse) await lockCourseStaff(tx, term.lessonType.id, term.startsAt);
    await lockStaff(tx, [fromStaffId, toStaffId]);

    const [allowed] = await tx
      .select({ id: staff.id })
      .from(staff)
      .innerJoin(staffLessonTypes, eq(staffLessonTypes.staffId, staff.id))
      .where(
        and(
          eq(staff.id, toStaffId),
          eq(staff.active, true),
          eq(staffLessonTypes.lessonTypeId, term.lessonType.id),
        ),
      )
      .limit(1);
    if (!allowed || toStaffId === fromStaffId) return { error: "Diese Person kann den Termin nicht übernehmen." };
    if (term.startsAt <= new Date()) return { error: "Der Termin hat schon begonnen." };
    const blocker = await blockerFor(term, toStaffId, tx);
    if (blocker) return { error: blocker };

    // Nur was noch steht: eine eben abgesagte oder verschobene Buchung nicht.
    const moved = await tx
      .update(bookings)
      .set({ staffId: toStaffId, updatedAt: new Date() })
      .where(
        and(
          eq(bookings.staffId, fromStaffId),
          eq(bookings.startsAt, term.startsAt),
          eq(bookings.lessonTypeId, term.lessonType.id),
          isCourse ? undefined : eq(bookings.id, term.id),
          occupiesTime(),
        ),
      )
      .returning({ reference: bookings.reference });
    if (moved.length === 0) return { error: "Der Termin wurde inzwischen abgesagt oder verschoben." };

    if (isCourse) {
      const day = zurichDay(term.startsAt);
      const time = zurichTime(term.startsAt);
      const sources = await sessionSources(term.lessonType.id, day, time, tx);
      const dates = sources.dates.filter((date) => date.staffId === fromStaffId);
      const rule = sources.rules.find((entry) => entry.staffId === fromStaffId);
      if (dates.length > 0) {
        await tx
          .update(availabilityExceptions)
          .set({ staffId: toStaffId })
          .where(inArray(availabilityExceptions.id, dates.map((date) => date.id)));
      }
      // Termin einer Serie: hier fällt er aus, bei der Vertretung steht er
      // als einzelnes Datum. Die Serie selbst bleibt, wie sie ist.
      if (rule) {
        await tx.insert(availabilityExceptions).values({
          staffId: fromStaffId,
          lessonTypeId: term.lessonType.id,
          day,
          startTime: time,
          endTime: rule.endTime,
          available: false,
          cancelledSession: true,
          note: "Kurstermin übergeben",
        });
        if (dates.length === 0) {
          await tx.insert(availabilityExceptions).values({
            staffId: toStaffId,
            lessonTypeId: term.lessonType.id,
            day,
            startTime: time,
            endTime: rule.endTime,
            ...sessionColumns(sessionDays(rule)),
            available: true,
          });
        }
      }
    }
    return { references: moved.map((entry) => entry.reference) };
  });
}
