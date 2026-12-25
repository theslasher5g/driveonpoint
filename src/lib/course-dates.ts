import "server-only";
import { and, eq, gt, gte, inArray, isNull, lte, ne, or } from "drizzle-orm";
import { ruleAppliesOn } from "./availability-rules";
import { courseFormatError, sessionColumns, sessionDays, sessionParts, type SlotPart } from "./course-parts";
import { db } from "./db";
import {
  availabilityExceptions,
  availabilityRules,
  bookings,
  lessonTypes,
  staff,
  staffLessonTypes,
} from "./db/schema";
import type { Executor } from "./staff-lock";
import { addDays, zurichDay, zurichTime, zurichWeekday } from "./time";

/**
 * Kurstermine kommen aus zwei Quellen: einzelnen Daten (Ausnahme mit
 * "verfügbar") und Serien (Regel: jede Woche, jeden 4. Montag …). Fällt ein
 * einzelner Termin einer Serie aus, steht dafür eine Ausnahme mit
 * `cancelledSession`. Hier kommen die drei zusammen, damit Buchung,
 * Warteliste, Sperre anderer Angebote und Hinweismails dieselben
 * Kurstermine sehen.
 *
 * Der Ausfall gilt nur für den Termin der Serie. Trägt jemand denselben Tag
 * danach als einzelnes Datum ein, ist das ein neuer, buchbarer Kurstermin.
 */

export type CourseWindow = {
  staffId: string;
  lessonTypeId: string;
  day: string;
  /** "HH:MM" */
  startTime: string;
  endTime: string;
  bufferMinutes: number;
  /** Alle Kurstage, der erste inbegriffen. */
  parts: SlotPart[];
};

type Query = {
  fromDay: string;
  untilDay: string;
  /** Nur dieser Kurs … */
  lessonTypeId?: string;
  /** … oder alle Kurse ausser diesem. */
  excludeLessonTypeId?: string;
  staffIds?: string[];
  /** Nur, was sich buchen lässt: aktive Personen, denen der Kurs zugeteilt
   * ist, und keine Kursform, die nicht (mehr) zugelassen ist. */
  bookableOnly?: boolean;
};

export async function courseWindows(query: Query, executor: Executor = db): Promise<CourseWindow[]> {
  if (query.staffIds && query.staffIds.length === 0) return [];

  const courses = await executor
    .select({ id: lessonTypes.id, slug: lessonTypes.slug, bufferMinutes: lessonTypes.bufferMinutes })
    .from(lessonTypes)
    .where(
      and(
        gt(lessonTypes.capacity, 1),
        eq(lessonTypes.active, true),
        query.lessonTypeId ? eq(lessonTypes.id, query.lessonTypeId) : undefined,
        query.excludeLessonTypeId ? ne(lessonTypes.id, query.excludeLessonTypeId) : undefined,
      ),
    );
  if (courses.length === 0) return [];
  const courseIds = courses.map((course) => course.id);
  const courseById = new Map(courses.map((course) => [course.id, course]));

  const staffFilter = query.staffIds ?? null;
  const [dates, rules, eligible] = await Promise.all([
    executor
      .select({
        staffId: availabilityExceptions.staffId,
        lessonTypeId: availabilityExceptions.lessonTypeId,
        day: availabilityExceptions.day,
        startTime: availabilityExceptions.startTime,
        endTime: availabilityExceptions.endTime,
        secondDayOffset: availabilityExceptions.secondDayOffset,
        secondStartTime: availabilityExceptions.secondStartTime,
        secondEndTime: availabilityExceptions.secondEndTime,
        furtherDays: availabilityExceptions.furtherDays,
        available: availabilityExceptions.available,
        cancelledSession: availabilityExceptions.cancelledSession,
      })
      .from(availabilityExceptions)
      .where(
        and(
          inArray(availabilityExceptions.lessonTypeId, courseIds),
          staffFilter ? inArray(availabilityExceptions.staffId, staffFilter) : undefined,
          gte(availabilityExceptions.day, query.fromDay),
          lte(availabilityExceptions.day, query.untilDay),
        ),
      ),
    executor
      .select()
      .from(availabilityRules)
      .where(
        and(
          inArray(availabilityRules.lessonTypeId, courseIds),
          staffFilter ? inArray(availabilityRules.staffId, staffFilter) : undefined,
          or(isNull(availabilityRules.validFrom), lte(availabilityRules.validFrom, query.untilDay)),
          or(isNull(availabilityRules.validUntil), gte(availabilityRules.validUntil, query.fromDay)),
        ),
      ),
    query.bookableOnly
      ? executor
          .select({ staffId: staffLessonTypes.staffId, lessonTypeId: staffLessonTypes.lessonTypeId })
          .from(staffLessonTypes)
          .innerJoin(staff, eq(staff.id, staffLessonTypes.staffId))
          .where(and(eq(staff.active, true), inArray(staffLessonTypes.lessonTypeId, courseIds)))
      : Promise.resolve(null),
  ]);

  const allowed = eligible ? new Set(eligible.map((row) => `${row.staffId}|${row.lessonTypeId}`)) : null;
  const key = (staffId: string, lessonTypeId: string, day: string, start: string) =>
    `${staffId}|${lessonTypeId}|${day}|${start}`;
  const cancelled = new Set(
    dates
      .filter((row) => row.cancelledSession)
      .map((row) => key(row.staffId, row.lessonTypeId!, row.day, row.startTime.slice(0, 5))),
  );

  const windows = new Map<string, CourseWindow>();
  const add = (
    staffId: string,
    lessonTypeId: string,
    day: string,
    source: Parameters<typeof sessionParts>[0],
  ) => {
    const start = source.startTime.slice(0, 5);
    const id = key(staffId, lessonTypeId, day, start);
    if (windows.has(id)) return;
    if (allowed && !allowed.has(`${staffId}|${lessonTypeId}`)) return;
    const course = courseById.get(lessonTypeId)!;
    const parts = sessionParts(source, day);
    if (query.bookableOnly && courseFormatError(course.slug, parts)) return;
    windows.set(id, {
      staffId,
      lessonTypeId,
      day,
      startTime: start,
      endTime: parts[0].endTime,
      bufferMinutes: course.bufferMinutes,
      parts,
    });
  };

  for (const row of dates) {
    if (row.available) add(row.staffId, row.lessonTypeId!, row.day, row);
  }
  if (rules.length > 0) {
    for (let day = query.fromDay; day <= query.untilDay; day = addDays(day, 1)) {
      const weekday = zurichWeekday(day);
      for (const rule of rules) {
        if (
          ruleAppliesOn(rule, day, weekday) &&
          !cancelled.has(key(rule.staffId, rule.lessonTypeId, day, rule.startTime.slice(0, 5)))
        ) {
          add(rule.staffId, rule.lessonTypeId, day, rule);
        }
      }
    }
  }

  return [...windows.values()].sort(
    (a, b) => a.day.localeCompare(b.day) || a.startTime.localeCompare(b.startTime),
  );
}

/**
 * Woher kommt ein bestimmter Kurstermin? Einzelne Daten und Serien, die an
 * diesem Tag zu dieser Zeit einen Termin ergeben — für Absagen und
 * Verschieben, die je nach Quelle anders vorgehen.
 */
export async function sessionSources(
  lessonTypeId: string,
  day: string,
  time: string,
  executor: Executor = db,
) {
  const [dates, rules, cancelled] = await Promise.all([
    executor
      .select()
      .from(availabilityExceptions)
      .where(
        and(
          eq(availabilityExceptions.lessonTypeId, lessonTypeId),
          eq(availabilityExceptions.day, day),
          eq(availabilityExceptions.startTime, time),
          eq(availabilityExceptions.available, true),
        ),
      ),
    executor.select().from(availabilityRules).where(eq(availabilityRules.lessonTypeId, lessonTypeId)),
    executor
      .select({ staffId: availabilityExceptions.staffId })
      .from(availabilityExceptions)
      .where(
        and(
          eq(availabilityExceptions.lessonTypeId, lessonTypeId),
          eq(availabilityExceptions.day, day),
          eq(availabilityExceptions.startTime, time),
          eq(availabilityExceptions.cancelledSession, true),
        ),
      ),
  ]);
  const weekday = zurichWeekday(day);
  const skipped = new Set(cancelled.map((row) => row.staffId));
  return {
    dates,
    rules: rules.filter(
      (rule) =>
        rule.startTime.slice(0, 5) === time &&
        !skipped.has(rule.staffId) &&
        ruleAppliesOn(rule, day, weekday),
    ),
  };
}

/**
 * Bevor eine Kursserie verschwindet (gelöscht oder das Angebot der Person
 * entzogen): Termine mit Anmeldungen als einzelne Daten sichern. Sonst
 * stünden die Angemeldeten ohne Kurstermin da und erführen nichts — so
 * bleiben sie im Kalender und lassen sich dort absagen oder verschieben.
 */
export async function keepBookedSessions(
  executor: Executor,
  rule: typeof availabilityRules.$inferSelect,
): Promise<number> {
  const booked = await executor
    .select({ startsAt: bookings.startsAt })
    .from(bookings)
    .where(
      and(
        eq(bookings.staffId, rule.staffId),
        eq(bookings.lessonTypeId, rule.lessonTypeId),
        ne(bookings.status, "abgesagt"),
        gt(bookings.startsAt, new Date()),
      ),
    );
  const time = rule.startTime.slice(0, 5);
  const days = [
    ...new Set(
      booked
        .filter((row) => zurichTime(row.startsAt) === time)
        .map((row) => zurichDay(row.startsAt))
        .filter((day) => ruleAppliesOn(rule, day, zurichWeekday(day))),
    ),
  ];
  if (days.length === 0) return 0;
  await executor.insert(availabilityExceptions).values(
    days.map((day) => ({
      staffId: rule.staffId,
      lessonTypeId: rule.lessonTypeId,
      day,
      startTime: time,
      endTime: rule.endTime,
      ...sessionColumns(sessionDays(rule)),
      available: true,
    })),
  );
  return days.length;
}
