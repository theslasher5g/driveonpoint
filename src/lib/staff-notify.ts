import "server-only";
import { and, eq, isNotNull } from "drizzle-orm";
import { occupiesTime } from "./booking";
import { sendStaffNotice, type StaffNotice } from "./booking-mail";
import { db } from "./db";
import { bookings, staff } from "./db/schema";

/**
 * Sagt der Fahrlehrperson per Mail, dass sich an ihrem Kalender etwas
 * geändert hat. Nur, wenn es jemand anders war: wer selbst einträgt oder
 * verschiebt, weiss es schon. Abschalten lässt es sich unter "Mein Konto".
 *
 * Wirft nie. Die Änderung steht bereits, ein Mailproblem darf sie nicht als
 * gescheitert erscheinen lassen.
 */
export async function notifyStaff(
  staffId: string | null | undefined,
  notice: StaffNotice,
  /** Wer die Änderung gemacht hat; leer bei der Kundschaft. */
  actorId?: string,
): Promise<void> {
  if (!staffId || staffId === actorId) return;
  try {
    const [person] = await db
      .select({ email: staff.email })
      .from(staff)
      .where(and(eq(staff.id, staffId), eq(staff.active, true), eq(staff.bookingMails, true)))
      .limit(1);
    if (person) await sendStaffNotice(person.email, notice);
  } catch (error) {
    console.error("Mail an die Fahrlehrperson konnte nicht versendet werden:", error);
  }
}

/** Alle, bei denen dieser Kurstermin gebucht ist. */
export async function courseStaffIds(lessonTypeId: string, startsAt: Date): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: bookings.staffId })
    .from(bookings)
    .where(
      and(
        eq(bookings.lessonTypeId, lessonTypeId),
        eq(bookings.startsAt, startsAt),
        isNotNull(bookings.staffId),
        occupiesTime(),
      ),
    );
  return rows.flatMap((row) => (row.id ? [row.id] : []));
}
