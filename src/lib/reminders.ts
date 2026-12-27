import "server-only";
import { and, asc, eq, gt, gte, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import { record } from "./audit";
import { bookingTimes } from "./booking";
import { sendBookingReminder, sendCourseDayReminder } from "./booking-mail";
import { bookingParts, COURSE_MAX_OFFSET } from "./course-parts";
import { db } from "./db";
import { bookings, lessonTypes } from "./db/schema";
import { notifyWaitlist } from "./waitlist";

const HOUR = 60 * 60 * 1000;

/**
 * Erinnerungen vor dem Termin.
 *
 * Läuft stündlich. Erfasst werden Termine, die in 24 bis 30 Stunden
 * beginnen: der erste Lauf in diesem Fenster verschickt die Erinnerung,
 * also meist rund 29 Stunden vorher — früh genug, dass die kostenlose Absage
 * (bis 24 Stunden vorher) noch ein paar Stunden offensteht. Fällt ein Lauf
 * aus, holt der nächste es nach; ein Termin, der unter 24 Stunden gerückt
 * ist, bekommt keine Erinnerung mehr, damit sie nicht erst am Morgen des
 * Termins ankommt.
 *
 * Wer erst vor Kurzem bestätigt hat, hat die Bestätigung noch frisch im
 * Postfach und bekommt keine zweite Mail zum selben Termin.
 */
export async function sendDueReminders(): Promise<number> {
  const now = new Date();

  const due = and(
    eq(bookings.status, "bestaetigt"),
    isNull(bookings.reminderSentAt),
    isNull(bookings.anonymisedAt),
    isNotNull(bookings.customerEmail),
    gt(bookings.startsAt, new Date(now.getTime() + 24 * HOUR)),
    lte(bookings.startsAt, new Date(now.getTime() + 30 * HOUR)),
    lt(bookings.confirmedAt, new Date(now.getTime() - 12 * HOUR)),
  );
  const waiting = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(due)
    .orderBy(asc(bookings.startsAt));

  if (waiting.length === 0) return 0;

  const offerings = await db
    .select({
      id: lessonTypes.id,
      name: lessonTypes.name,
      durationMinutes: lessonTypes.durationMinutes,
      capacity: lessonTypes.capacity,
      slug: lessonTypes.slug,
    })
    .from(lessonTypes);
  const offeringById = new Map(offerings.map((offering) => [offering.id, offering]));

  let sent = 0;
  for (const { id } of waiting) {
    // Jede Buchung einzeln und erst unmittelbar vor dem Senden beanspruchen,
    // mit denselben Bedingungen wie oben: überschneiden sich zwei Läufe,
    // bekommt trotzdem jede höchstens eine Erinnerung, und wer inzwischen
    // abgesagt hat, keine mehr. Alle auf einmal zu beanspruchen hiesse: nach
    // einem Neustart mitten im Versand gingen die übrigen leer aus.
    const claimedAt = new Date();
    const [entry] = await db
      .update(bookings)
      .set({ reminderSentAt: claimedAt })
      .where(and(eq(bookings.id, id), due))
      .returning({
        reference: bookings.reference,
        cancelToken: bookings.cancelToken,
        ...bookingTimes,
        lessonTypeId: bookings.lessonTypeId,
        customerName: bookings.customerName,
        customerEmail: bookings.customerEmail,
        movedBy: bookings.movedBy,
      });
    if (!entry) continue;

    const offering = entry.lessonTypeId ? offeringById.get(entry.lessonTypeId) : undefined;
    try {
      await sendBookingReminder({
        to: entry.customerEmail!,
        name: entry.customerName ?? "",
        reference: entry.reference,
        cancelToken: entry.cancelToken,
        movedBySchool: entry.movedBy === "fahrschule",
        lessonName: offering?.name ?? "Termin",
        startsAt: entry.startsAt,
        durationMinutes: offering?.durationMinutes ?? null,
        // Ohne Angebot (gelöscht) im Zweifel als Einzellektion behandeln.
        capacity: offering?.capacity ?? 1,
        slug: offering?.slug,
        // Kurse: mit Ende und allen Kurstagen.
        ...((offering?.capacity ?? 1) > 1 ? { parts: bookingParts(entry) } : {}),
      });
      sent += 1;
    } catch (error) {
      // Freigeben, damit der nächste Lauf es noch einmal versucht, solange
      // der Termin im Fenster liegt.
      console.error(`Erinnerung für ${entry.reference} konnte nicht versendet werden:`, error);
      await db
        .update(bookings)
        .set({ reminderSentAt: null })
        .where(and(eq(bookings.id, id), eq(bookings.reminderSentAt, claimedAt)));
    }
  }

  if (sent > 0) {
    await record("erinnerung.versendet", { label: "System" }, { anzahl: sent });
  }
  return sent;
}

/**
 * Erinnerungen vor dem 2., 3. und 4. Kurstag, im selben Zeitfenster wie oben.
 * Zwischen zwei Kursabenden liegt oft eine Woche, und wer einen Block
 * verpasst, bekommt keine Bescheinigung.
 *
 * Verschickt wird nur, wenn der vorherige Kurstag schon vorbei ist: bei
 * Freitag und Samstag käme die Mail sonst noch vor dem Freitag, kurz nach
 * der ersten Erinnerung.
 */
export async function sendCourseDayReminders(): Promise<number> {
  const now = new Date();
  const running = await db
    .select({ id: bookings.id, ...bookingTimes, remindedDay: bookings.followupRemindedDay, lessonName: lessonTypes.name })
    .from(bookings)
    .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
    .where(
      and(
        eq(bookings.status, "bestaetigt"),
        isNull(bookings.noShowAt),
        isNull(bookings.anonymisedAt),
        isNotNull(bookings.customerEmail),
        isNotNull(bookings.secondStartsAt),
        lte(bookings.startsAt, now),
        gte(bookings.startsAt, new Date(now.getTime() - (COURSE_MAX_OFFSET + 1) * 24 * HOUR)),
      ),
    )
    .orderBy(asc(bookings.startsAt));

  let sent = 0;
  for (const row of running) {
    const parts = bookingParts(row);
    const index = parts.findIndex(
      (part, position) =>
        position > 0 &&
        parts[position - 1].endsAt <= now &&
        part.startsAt.getTime() > now.getTime() + 24 * HOUR &&
        part.startsAt.getTime() <= now.getTime() + 30 * HOUR,
    );
    if (index < 0 || (row.remindedDay ?? 1) >= index + 1) continue;

    // Einzeln beanspruchen, wie oben: zwei Läufe gleichzeitig verschicken
    // trotzdem nur eine Mail, und wer eben abgesagt hat, bekommt keine.
    const [entry] = await db
      .update(bookings)
      .set({ followupRemindedDay: index + 1 })
      .where(
        and(
          eq(bookings.id, row.id),
          eq(bookings.status, "bestaetigt"),
          eq(bookings.startsAt, row.startsAt),
          isNotNull(bookings.customerEmail),
          sql`coalesce(${bookings.followupRemindedDay}, 1) < ${index + 1}`,
        ),
      )
      .returning({
        reference: bookings.reference,
        customerName: bookings.customerName,
        customerEmail: bookings.customerEmail,
      });
    if (!entry) continue;

    try {
      await sendCourseDayReminder({
        to: entry.customerEmail!,
        name: entry.customerName ?? "",
        reference: entry.reference,
        lessonName: row.lessonName ?? "Kurs",
        parts,
        index,
      });
      sent += 1;
    } catch (error) {
      console.error(`Erinnerung an den Kurstag für ${entry.reference} konnte nicht versendet werden:`, error);
      await db
        .update(bookings)
        .set({ followupRemindedDay: row.remindedDay })
        .where(and(eq(bookings.id, row.id), eq(bookings.followupRemindedDay, index + 1)));
    }
  }

  if (sent > 0) {
    await record("erinnerung.versendet", { label: "System" }, { anzahl: sent, weitereKurstage: true });
  }
  return sent;
}

/**
 * Löscht Online-Buchungen, die nie per Mail bestätigt wurden. Sie zählen
 * nach Ablauf der Frist schon nicht mehr als belegt (siehe occupiesTime);
 * hier verschwinden auch die Personendaten. Ein vollständiges Löschen statt
 * Anonymisieren, weil nie ein Termin zustande kam — für Buchhaltung und
 * Auslastung gibt es nichts aufzuheben.
 */
export async function deleteExpiredRequests(): Promise<number> {
  const removed = await db
    .delete(bookings)
    .where(and(eq(bookings.status, "angefragt"), lt(bookings.confirmExpiresAt, sql`now()`)))
    .returning({ id: bookings.id, lessonTypeId: bookings.lessonTypeId, startsAt: bookings.startsAt });

  if (removed.length > 0) {
    await record("buchung.verfallen", { label: "System" }, { anzahl: removed.length });
  }

  // Hielt eine nie bestätigte Anfrage den letzten Kursplatz, ist er jetzt frei.
  const sessions = new Map(removed.map((row) => [`${row.lessonTypeId}|${row.startsAt.toISOString()}`, row]));
  for (const row of sessions.values()) await notifyWaitlist(row.lessonTypeId, row.startsAt);
  return removed.length;
}
