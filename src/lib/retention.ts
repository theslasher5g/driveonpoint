import "server-only";
import { and, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import { db } from "./db";
import { auditLog, availabilityExceptions, bookings } from "./db/schema";
import { pruneSessions } from "./auth/session";
import { pruneRateLimits } from "./rate-limit";
import { deleteExpiredRequests } from "./reminders";
import { ABSENCE_NOTE_DAYS } from "./retention-period";
import { rememberReviewRequests } from "./reviews";
import { createDueCards, deleteExpiredStudents, linkBookings } from "./students";
import { addDays, todayInZurich } from "./time";
import { pruneWaitlist } from "./waitlist";

/**
 * So lange bleibt das Protokoll stehen: lang genug, um einen Vorfall oder eine
 * Preisänderung auch Monate später nachzuvollziehen, aber nicht auf Dauer —
 * es enthält Namen des Teams und wann sich wer angemeldet hat.
 */
const AUDIT_RETENTION_MONTHS = 12;

/**
 * Löscht die Personendaten der Kundschaft nach Ablauf der Aufbewahrungsfrist.
 *
 * Name, Mailadresse, Telefonnummer und Bemerkung werden geleert, der Termin
 * selbst bleibt als anonyme Zeile bestehen. Damit verschwinden die
 * Personendaten fristgerecht, während Auslastung und Umsatz nachvollziehbar
 * bleiben — ein vollständiges Löschen würde die Buchhaltung zerreissen.
 *
 * Auch der Absage-Token wird entwertet: ein alter Link aus einer Mail darf
 * nach der Frist nichts mehr auslösen.
 */
export async function purgeExpiredCustomerData(): Promise<number> {
  const now = new Date();
  await rememberReviewRequests(now);
  // Zuerst an die Ausbildungskarte hängen: ohne Namen liesse sich die Stunde
  // danach niemandem mehr zuordnen.
  await linkBookings();

  const purged = await db
    .update(bookings)
    .set({
      customerName: null,
      customerEmail: null,
      customerPhone: null,
      customerNote: null,
      // Nicht crypto.randomUUID() in JavaScript: das würde für alle
      // betroffenen Zeilen denselben Wert liefern, weil er nur einmal beim
      // Aufbau dieser einen UPDATE-Anweisung berechnet wird, nicht je Zeile.
      // Das verletzt den eindeutigen Index, sobald an einem Lauf mehr als
      // eine Buchung fällig ist — gen_random_uuid() läuft dagegen in
      // Postgres selbst, einmal pro betroffener Zeile.
      cancelToken: sql`'verfallen:' || gen_random_uuid()`,
      confirmToken: null,
      anonymisedAt: now,
      updatedAt: now,
    })
    .where(and(lte(bookings.purgeAfter, now), isNull(bookings.anonymisedAt)))
    .returning({ id: bookings.id });

  if (purged.length > 0) {
    await db.insert(auditLog).values({
      action: "aufbewahrung.geloescht",
      actorLabel: "System",
      detail: { anzahl: purged.length },
    });
  }

  return purged.length;
}

/**
 * Bemerkungen zu vergangenen Abwesenheiten („Arzttermin“, „Operation“) können
 * Gesundheitsdaten sein. Deshalb verschwindet der Text viel früher als die
 * Kundendaten; die Zeile selbst bleibt, der Kalender zeigt weiterhin,
 * wann jemand abwesend war.
 */
async function clearOldAbsenceNotes(): Promise<void> {
  await db
    .update(availabilityExceptions)
    .set({ note: null })
    .where(
      and(
        isNotNull(availabilityExceptions.note),
        lt(availabilityExceptions.day, addDays(todayInZurich(), -ABSENCE_NOTE_DAYS)),
      ),
    );
}

async function createCards(): Promise<void> {
  const count = await createDueCards();
  if (count > 0) {
    await db.insert(auditLog).values({
      action: "ausbildungskarte.angelegt",
      actorLabel: "System",
      detail: { anzahl: count },
    });
  }
}

/** Ausbildungskarten laufen ab der letzten Lektion, nicht je Termin (siehe lib/students.ts). */
async function purgeStudents(): Promise<void> {
  const count = await deleteExpiredStudents();
  if (count > 0) {
    await db.insert(auditLog).values({
      action: "ausbildungskarte.frist-abgelaufen",
      actorLabel: "System",
      detail: { anzahl: count },
    });
  }
}

async function pruneAuditLog(): Promise<void> {
  await db
    .delete(auditLog)
    .where(lt(auditLog.occurredAt, sql`now() - make_interval(months => ${AUDIT_RETENTION_MONTHS})`));
}

/** Vollständiger Aufräumlauf, täglich angestossen. */
export async function runRetention(): Promise<{ bookings: number }> {
  // Vor dem Löschen: danach fehlen Name und Nummer für die Karte.
  await createCards();
  const count = await purgeExpiredCustomerData();
  // Eigentlich Sache des stündlichen Laufs; hier nochmals, falls der auf
  // einem Server (noch) nicht eingerichtet ist.
  await deleteExpiredRequests();
  await pruneWaitlist();
  await pruneSessions();
  await pruneRateLimits();
  await clearOldAbsenceNotes();
  await purgeStudents();
  await pruneAuditLog();
  return { bookings: count };
}
