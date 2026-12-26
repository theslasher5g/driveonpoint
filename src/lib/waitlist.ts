import "server-only";
import { and, asc, eq, gt, gte, isNull, lte, or, sql } from "drizzle-orm";
import { freeSeatsAt, occupiesTime } from "./booking";
import { courseWindows } from "./course-dates";
import { COURSE_HORIZON_DAYS } from "./course-horizon";
import type { SlotPart } from "./course-parts";
import { sendWaitlistNotification } from "./booking-mail";
import { phoneKey } from "./customer-history";
import { db } from "./db";
import { bookings, lessonTypes, waitlistEntries, type LessonType } from "./db/schema";
import { addDays, isCalendarDay, todayInZurich, zurichDay, zurichTime, zurichToInstant } from "./time";
import { sendWaitlistCallUs } from "./waitlist-mail";

/**
 * Warteliste für ausgebuchte Kurse.
 *
 * Ein Kurstermin ist ein einzelnes Datum oder ein Termin einer Serie unter
 * Verfügbarkeit (siehe course-dates.ts). Ist er voll, verschwindet er aus
 * der Buchung — hier wird er wieder gefunden, damit man sich eintragen kann.
 * Wird ein Platz frei, bekommen alle Eingetragenen eine Mail, wer zuerst
 * bucht, hat ihn.
 */

/** So lange bekommt dieselbe Person keine zweite Mail zum selben Kurs. */
const NOTIFY_PAUSE_MS = 12 * 60 * 60 * 1000;

export type FullSession = {
  day: string;
  time: string;
  startsAt: Date;
  endTime: string;
  /** Alle Kurstage. */
  parts: SlotPart[];
};

/** Ausgebuchte Kurstermine im buchbaren Zeitraum, frühester zuerst. */
export async function fullCourseSessions(
  lessonType: LessonType,
  fromDay: string = todayInZurich(),
  days: number = COURSE_HORIZON_DAYS,
): Promise<FullSession[]> {
  if (lessonType.capacity <= 1) return [];

  // Einzelne Kurstermine und Serien, ohne ausgefallene.
  const dates = await courseWindows({
    fromDay,
    untilDay: addDays(fromDay, days - 1),
    lessonTypeId: lessonType.id,
    bookableOnly: true,
  });

  if (dates.length === 0) return [];

  // Belegte Plätze aller Kurstermine in einer Abfrage statt einzeln. Je
  // Person: geben zwei denselben Kurs zur selben Zeit, hat jede ihre eigenen
  // Plätze, und zusammengezählt galt der Kurs bei halber Belegung als voll.
  const counts = await db
    .select({
      startsAt: bookings.startsAt,
      staffId: bookings.staffId,
      count: sql<number>`count(*)::int`,
    })
    .from(bookings)
    .where(
      and(
        eq(bookings.lessonTypeId, lessonType.id),
        occupiesTime(),
        gte(bookings.startsAt, zurichToInstant(dates[0].day, "00:00")),
        lte(bookings.startsAt, zurichToInstant(dates[dates.length - 1].day, "23:59")),
      ),
    )
    .groupBy(bookings.startsAt, bookings.staffId);
  const taken = new Map(counts.map((row) => [`${row.staffId}|${row.startsAt.toISOString()}`, row.count]));

  const now = Date.now();
  const sessions = new Map<string, { session: FullSession; staffIds: string[] }>();
  for (const date of dates) {
    const time = date.startTime.slice(0, 5);
    const startsAt = zurichToInstant(date.day, time);
    if (startsAt.getTime() <= now) continue;
    const key = startsAt.toISOString();
    const known = sessions.get(key);
    if (known) known.staffIds.push(date.staffId);
    else {
      sessions.set(key, {
        session: { day: date.day, time, startsAt, endTime: date.endTime, parts: date.parts },
        staffIds: [date.staffId],
      });
    }
  }

  const full: FullSession[] = [];
  for (const [key, { session, staffIds }] of sessions) {
    const booked = staffIds.filter((id) => (taken.get(`${id}|${key}`) ?? 0) >= lessonType.capacity).length;
    if (booked === 0) continue;
    // Bei einer Person ausgebucht, bei der anderen nicht: deren Plätze
    // zählen nur, wenn sie an dem Tag auch da ist.
    if (booked < staffIds.length && (await freeSeatsAt(lessonType, session.startsAt)) > 0) continue;
    full.push(session);
  }

  return full;
}

/** Ist genau dieser Kurstermin ausgebucht? Für das Eintragen auf die Warteliste. */
export async function isSessionFull(lessonType: LessonType, day: string, time: string) {
  if (!isCalendarDay(day)) return false;
  const sessions = await fullCourseSessions(lessonType, day, 1);
  return sessions.some((session) => session.time === time);
}

/**
 * Nach einer Absage, einem Verschieben oder einer verfallenen Anfrage: ist
 * wieder Platz, bekommen alle auf der Warteliste Bescheid. Wirft nie —
 * die auslösende Aktion (etwa die Absage) steht schon und soll nicht an
 * einem Mailproblem scheitern.
 *
 * Innerhalb der Vorlaufzeit lässt sich online nicht mehr buchen; dann bittet
 * die Mail um einen Anruf, statt auf eine Seite ohne diesen Termin zu führen.
 */
export async function notifyWaitlist(
  lessonTypeId: string | null,
  startsAt: Date,
  /** Jemand ist zu einem anderen Termin gewechselt. Das sieht man dem alten
   * Kurstermin danach nicht mehr an, anders als eine Absage. */
  movedAway = false,
): Promise<void> {
  if (!lessonTypeId || startsAt.getTime() <= Date.now()) return;
  try {
    const [lessonType] = await db
      .select()
      .from(lessonTypes)
      .where(eq(lessonTypes.id, lessonTypeId))
      .limit(1);
    if (!lessonType || !lessonType.active || lessonType.capacity <= 1) return;

    const waiting = await db
      .select()
      .from(waitlistEntries)
      .where(and(eq(waitlistEntries.lessonTypeId, lessonTypeId), eq(waitlistEntries.startsAt, startsAt)))
      .orderBy(asc(waitlistEntries.createdAt));
    if (waiting.length === 0) return;

    // Nur Plätze, die sich wirklich belegen lassen: ist der Kurstermin
    // inzwischen weg oder die Kursleitung abwesend, gibt es keinen.
    const seatsFree = await freeSeatsAt(lessonType, startsAt);
    if (seatsFree <= 0) return;

    const lastChange = await lastSeatChange(lessonTypeId, startsAt);
    const now = new Date();
    const bookable = startsAt.getTime() >= now.getTime() + lessonType.leadTimeHours * 60 * 60 * 1000;
    const day = zurichDay(startsAt);
    const time = zurichTime(startsAt);

    for (const entry of waiting) {
      const before = entry.notifiedAt;
      // Hält jemand den Platz immer wieder, ohne zu bestätigen, wurde er
      // stündlich "frei", und die ganze Liste bekam jedes Mal dieselbe Mail.
      // Eine echte Buchung oder Absage seither ist dagegen eine Neuigkeit.
      if (
        before &&
        !movedAway &&
        now.getTime() - before.getTime() < NOTIFY_PAUSE_MS &&
        !(lastChange && lastChange > before)
      ) {
        continue;
      }

      // Erst beanspruchen, dann senden: werden zwei Plätze im selben Moment
      // frei, geht trotzdem nur eine Mail raus.
      const claimed = await db
        .update(waitlistEntries)
        .set({ notifiedAt: now })
        .where(
          and(
            eq(waitlistEntries.id, entry.id),
            before ? eq(waitlistEntries.notifiedAt, before) : isNull(waitlistEntries.notifiedAt),
          ),
        )
        .returning({ id: waitlistEntries.id });
      if (claimed.length === 0) continue;

      const details = {
        to: entry.email,
        name: entry.name,
        lessonName: lessonType.name,
        day,
        time,
        seatsFree,
        removeToken: entry.token,
      };
      try {
        if (bookable) await sendWaitlistNotification({ ...details, slug: lessonType.slug });
        else await sendWaitlistCallUs(details);
      } catch (error) {
        console.error("Wartelisten-Mail konnte nicht versendet werden:", error);
        // Beim nächsten freien Platz noch einmal versuchen.
        await db
          .update(waitlistEntries)
          .set({ notifiedAt: before })
          .where(and(eq(waitlistEntries.id, entry.id), eq(waitlistEntries.notifiedAt, now)));
      }
    }
  } catch (error) {
    console.error("Warteliste konnte nicht benachrichtigt werden:", error);
  }
}

/**
 * Wann hat an diesem Kurstermin zuletzt jemand verbindlich gebucht oder
 * abgesagt? Anfragen, die nie bestätigt wurden, zählen nicht.
 */
async function lastSeatChange(lessonTypeId: string, startsAt: Date): Promise<Date | null> {
  const rows = await db
    .select({ confirmedAt: bookings.confirmedAt, cancelledAt: bookings.cancelledAt })
    .from(bookings)
    .where(and(eq(bookings.lessonTypeId, lessonTypeId), eq(bookings.startsAt, startsAt)));
  const times = rows.flatMap((row) => [row.confirmedAt, row.cancelledAt]).filter((at): at is Date => !!at);
  return times.length > 0 ? new Date(Math.max(...times.map((at) => at.getTime()))) : null;
}

/**
 * Wer den Kurs gebucht hat, steht nicht mehr auf der Warteliste. Trägt das
 * Team jemanden nach einem Anruf ein, fehlt oft die Mailadresse — dann gilt
 * die Telefonnummer.
 */
export async function removeFromWaitlist(
  lessonTypeId: string | null,
  startsAt: Date,
  email: string | null,
  phone: string | null = null,
) {
  const mail = email?.trim().toLowerCase();
  const digits = phoneKey(phone);
  if (!lessonTypeId || (!mail && !digits)) return;
  await db
    .delete(waitlistEntries)
    .where(
      and(
        eq(waitlistEntries.lessonTypeId, lessonTypeId),
        eq(waitlistEntries.startsAt, startsAt),
        or(
          mail ? sql`lower(${waitlistEntries.email}) = ${mail}` : undefined,
          digits
            ? sql`right(regexp_replace(${waitlistEntries.phone}, '\\D', '', 'g'), 9) = ${digits}`
            : undefined,
        ),
      ),
    );
}

/** Nach dem Kurstermin braucht niemand mehr die Einträge — samt Personendaten weg. */
export async function pruneWaitlist(): Promise<number> {
  const removed = await db
    .delete(waitlistEntries)
    .where(lte(waitlistEntries.startsAt, new Date()))
    .returning({ id: waitlistEntries.id });
  return removed.length;
}

/** Wartelisten der Woche für den Team-Kalender. */
export async function waitlistsBetween(from: Date, to: Date) {
  return db
    .select({
      id: waitlistEntries.id,
      lessonTypeId: waitlistEntries.lessonTypeId,
      startsAt: waitlistEntries.startsAt,
      name: waitlistEntries.name,
      phone: waitlistEntries.phone,
      lessonName: lessonTypes.name,
      notifiedAt: waitlistEntries.notifiedAt,
    })
    .from(waitlistEntries)
    .innerJoin(lessonTypes, eq(lessonTypes.id, waitlistEntries.lessonTypeId))
    .where(and(gt(waitlistEntries.startsAt, from), lte(waitlistEntries.startsAt, to)))
    .orderBy(asc(waitlistEntries.startsAt), asc(waitlistEntries.createdAt));
}
