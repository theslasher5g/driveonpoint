import "server-only";
import { and, asc, eq, inArray } from "drizzle-orm";
import { occupiesTime } from "./booking";
import { sendCourseCancellation } from "./booking-mail";
import { sessionSources } from "./course-dates";
import { db } from "./db";
import {
  availabilityExceptions,
  bookings,
  lessonTypes,
  staffLessonTypes,
  waitlistEntries,
  type LessonType,
} from "./db/schema";
import { lockStaff, type Executor, type Tx } from "./staff-lock";
import { zurichDay, zurichTime } from "./time";

/**
 * Einen ganzen Kurstermin absagen — statt zwölf Buchungen einzeln.
 *
 * Ein Kurstermin ist ein Angebot zu einer Startzeit (siehe findSlots). Alle
 * Angemeldeten werden abgesagt und bekommen eine Mail, die Warteliste
 * ebenso, und der Termin verschwindet aus der Verfügbarkeit, damit ihn
 * niemand neu bucht (bei einer Serie nur dieser eine Termin).
 */

export async function courseSession(lessonTypeId: string, startsAt: Date, executor: Executor = db) {
  const [lessonType] = await executor
    .select()
    .from(lessonTypes)
    .where(eq(lessonTypes.id, lessonTypeId))
    .limit(1);

  const [participants, waiting] = await Promise.all([
    executor
      .select({
        id: bookings.id,
        reference: bookings.reference,
        status: bookings.status,
        customerName: bookings.customerName,
        customerEmail: bookings.customerEmail,
        customerPhone: bookings.customerPhone,
        staffId: bookings.staffId,
        cancelToken: bookings.cancelToken,
        endsAt: bookings.endsAt,
        secondStartsAt: bookings.secondStartsAt,
        secondEndsAt: bookings.secondEndsAt,
      })
      .from(bookings)
      .where(
        and(
          eq(bookings.lessonTypeId, lessonTypeId),
          eq(bookings.startsAt, startsAt),
          occupiesTime(),
        ),
      )
      .orderBy(asc(bookings.createdAt)),
    executor
      .select()
      .from(waitlistEntries)
      .where(and(eq(waitlistEntries.lessonTypeId, lessonTypeId), eq(waitlistEntries.startsAt, startsAt))),
  ]);

  return { lessonType, participants, waiting };
}

/**
 * Sperrt alle, bei denen sich dieser Kurs buchen lässt oder gebucht ist.
 * Absage und Verschieben lesen die Anmeldungen erst danach: vorher kam eine
 * Buchung, die im selben Moment einging, auf einen Kurs zu stehen, den es
 * nicht mehr gab.
 */
export async function lockCourseStaff(tx: Tx, lessonTypeId: string, startsAt: Date): Promise<void> {
  const [assigned, booked, sources] = await Promise.all([
    tx
      .select({ id: staffLessonTypes.staffId })
      .from(staffLessonTypes)
      .where(eq(staffLessonTypes.lessonTypeId, lessonTypeId)),
    tx
      .select({ id: bookings.staffId })
      .from(bookings)
      .where(and(eq(bookings.lessonTypeId, lessonTypeId), eq(bookings.startsAt, startsAt))),
    sessionSources(lessonTypeId, zurichDay(startsAt), zurichTime(startsAt), tx),
  ]);
  await lockStaff(tx, [
    ...assigned.map((row) => row.id),
    ...booked.flatMap((row) => (row.id ? [row.id] : [])),
    ...[...sources.dates, ...sources.rules].map((row) => row.staffId),
  ]);
}

export async function cancelCourseSession({
  lessonTypeId,
  startsAt,
  message,
}: {
  lessonTypeId: string;
  startsAt: Date;
  message: string | null;
}): Promise<{ cancelled: string[]; waitlist: number; mailsFailed: number }> {
  const day = zurichDay(startsAt);
  const time = zurichTime(startsAt);

  const done = await db.transaction(async (tx) => {
    const [lessonType] = await tx.select().from(lessonTypes).where(eq(lessonTypes.id, lessonTypeId)).limit(1);
    if (!lessonType || lessonType.capacity <= 1) return null;
    await lockCourseStaff(tx, lessonTypeId, startsAt);

    const now = new Date();
    const cancelled = await tx
      .update(bookings)
      .set({ status: "abgesagt", cancelledAt: now, cancelledBy: "fahrschule", updatedAt: now })
      // Wer im selben Moment selbst abgesagt oder auf einen anderen Termin
      // verschoben hat, behält das — und bekommt auch keine Absagemail.
      .where(and(eq(bookings.lessonTypeId, lessonTypeId), eq(bookings.startsAt, startsAt), occupiesTime(now)))
      .returning({
        reference: bookings.reference,
        customerName: bookings.customerName,
        customerEmail: bookings.customerEmail,
      });

    const waiting = await clearWaitlist(tx, lessonTypeId, startsAt);

    // Der Kurstermin selbst: sonst stünde er sofort wieder frei zur Buchung.
    // Ein einzelnes Datum verschwindet, ein Termin einer Serie wird als
    // ausgefallen vermerkt — die Serie läuft danach weiter.
    const { dates, rules } = await sessionSources(lessonTypeId, day, time, tx);
    if (dates.length > 0) {
      await tx
        .delete(availabilityExceptions)
        .where(inArray(availabilityExceptions.id, dates.map((date) => date.id)));
    }
    if (rules.length > 0) {
      await tx.insert(availabilityExceptions).values(
        rules.map((rule) => ({
          staffId: rule.staffId,
          lessonTypeId,
          day,
          startTime: time,
          endTime: rule.endTime,
          available: false,
          cancelledSession: true,
          note: "Kurstermin abgesagt",
        })),
      );
    }
    return { lessonType, cancelled, waiting };
  });
  if (!done) return { cancelled: [], waitlist: 0, mailsFailed: 0 };

  // Erst nach den Änderungen: ein Mailproblem soll die Absage nicht aufhalten.
  const mailsFailed = await sendCancellations(done.lessonType, startsAt, message, [
    ...done.cancelled
      .filter((entry) => entry.customerEmail)
      .map((entry) => ({ to: entry.customerEmail!, name: entry.customerName ?? "", reference: entry.reference })),
    ...done.waiting.map((entry) => ({ to: entry.email, name: entry.name, reference: null })),
  ]);

  return {
    cancelled: done.cancelled.map((entry) => entry.reference),
    waitlist: done.waiting.length,
    mailsFailed,
  };
}

/**
 * Ein einzelnes Kursdatum einer Person entfernen, unter Verfügbarkeit.
 *
 * Betrifft nur ihren eigenen Eintrag: gibt eine Kollegin denselben Kurs zur
 * selben Zeit, bleiben deren Kurstermin und die gemeinsame Warteliste
 * stehen. Mit eigenen Anmeldungen geht es nicht — die Angemeldeten stünden
 * ohne Kurstermin da und erführen nichts davon.
 */
export async function removeCourseDate(input: {
  id: string;
  staffId: string;
  lessonTypeId: string;
  startsAt: Date;
}): Promise<{ removed: boolean; participants: number }> {
  const done = await db.transaction(async (tx) => {
    await lockCourseStaff(tx, input.lessonTypeId, input.startsAt);
    const { lessonType, participants } = await courseSession(input.lessonTypeId, input.startsAt, tx);
    const own = participants.filter((participant) => participant.staffId === input.staffId).length;
    if (own > 0) return { removed: false, participants: own, lessonType, waiting: [] };

    await tx
      .delete(availabilityExceptions)
      .where(and(eq(availabilityExceptions.id, input.id), eq(availabilityExceptions.staffId, input.staffId)));

    const left = await sessionSources(
      input.lessonTypeId,
      zurichDay(input.startsAt),
      zurichTime(input.startsAt),
      tx,
    );
    const stillHeld = left.dates.length + left.rules.length + participants.length > 0;
    // Niemand gibt den Kurs mehr: wer darauf wartet, erfährt es per Mail.
    const waiting = stillHeld ? [] : await clearWaitlist(tx, input.lessonTypeId, input.startsAt);
    return { removed: true, participants: 0, lessonType, waiting };
  });

  if (done.waiting.length > 0) {
    await sendCancellations(
      done.lessonType,
      input.startsAt,
      null,
      done.waiting.map((entry) => ({ to: entry.email, name: entry.name, reference: null })),
    );
  }
  return { removed: done.removed, participants: done.participants };
}

function clearWaitlist(tx: Tx, lessonTypeId: string, startsAt: Date) {
  return tx
    .delete(waitlistEntries)
    .where(and(eq(waitlistEntries.lessonTypeId, lessonTypeId), eq(waitlistEntries.startsAt, startsAt)))
    .returning({ email: waitlistEntries.email, name: waitlistEntries.name });
}

/** Gibt zurück, wie viele Mails nicht rausgingen. */
async function sendCancellations(
  lessonType: LessonType,
  startsAt: Date,
  message: string | null,
  recipients: { to: string; name: string; reference: string | null }[],
): Promise<number> {
  let failed = 0;
  for (const recipient of recipients) {
    try {
      await sendCourseCancellation({
        ...recipient,
        lessonName: lessonType.name,
        slug: lessonType.slug,
        day: zurichDay(startsAt),
        time: zurichTime(startsAt),
        message,
      });
    } catch (error) {
      failed += 1;
      console.error("Absagemail zum Kurs konnte nicht versendet werden:", error);
    }
  }
  return failed;
}
