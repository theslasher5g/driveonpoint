import "server-only";
import { and, eq, ne } from "drizzle-orm";
import { record } from "./audit";
import { sendStaffCancellation } from "./booking-mail";
import { db } from "./db";
import { bookings, lessonTypes } from "./db/schema";
import { notifyStaff } from "./staff-notify";
import { notifyWaitlist } from "./waitlist";

export type StaffCancelResult = {
  /** "schon": war bereits abgesagt. */
  outcome: "abgesagt" | "schon";
  reference: string;
  customerName: string | null;
  customerPhone: string | null;
  startsAt: Date;
  /** "keine": keine Adresse hinterlegt. "vorbei": schon begonnen, bewusst ohne Mail. */
  mail: "ja" | "keine" | "fehler" | "vorbei";
};

/** Absage durch die Fahrschule, inklusive Benachrichtigung der Kundschaft. */
export async function cancelBookingByStaff(
  id: string,
  user: { id: string; name: string },
): Promise<StaffCancelResult | null> {
  const [entry] = await db
    .select({
      reference: bookings.reference,
      startsAt: bookings.startsAt,
      customerName: bookings.customerName,
      customerEmail: bookings.customerEmail,
      customerPhone: bookings.customerPhone,
      lessonName: lessonTypes.name,
      lessonSlug: lessonTypes.slug,
      lessonTypeId: bookings.lessonTypeId,
    })
    .from(bookings)
    .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
    .where(eq(bookings.id, id))
    .limit(1);
  if (!entry) return null;

  const { reference, customerName, customerPhone } = entry;
  const now = new Date();
  // Nur wenn er noch steht: hat die Kundschaft im selben Moment selbst
  // abgesagt, bleibt das ihre Absage, und es geht keine zweite Mail raus.
  const changed = await db
    .update(bookings)
    .set({ status: "abgesagt", cancelledAt: now, cancelledBy: "fahrschule", updatedAt: now })
    .where(and(eq(bookings.id, id), ne(bookings.status, "abgesagt")))
    // Beginn aus der geänderten Zeile: wurde er eben noch verschoben,
    // nennt die Mail die Zeit, die wirklich abgesagt ist.
    .returning({ startsAt: bookings.startsAt, staffId: bookings.staffId });
  if (changed.length === 0) {
    return { outcome: "schon", reference, customerName, customerPhone, startsAt: entry.startsAt, mail: "keine" };
  }
  const { startsAt, staffId } = changed[0];
  // Nachträglich aufgeräumt: "Dein Termin ist abgesagt" zu einer Stunde von
  // gestern verwirrt nur, und auf der Warteliste ist auch niemand mehr.
  const over = startsAt.getTime() <= now.getTime();

  // Ein Platz im Kurs ist frei — die Warteliste erfährt es.
  await notifyWaitlist(entry.lessonTypeId, startsAt);

  await record("buchung.abgesagt-intern", { id: user.id, label: user.name }, {
    referenz: reference,
    ...(over ? { nachtraeglich: "ja" } : {}),
  });

  let mail: StaffCancelResult["mail"] = over ? "vorbei" : "keine";
  if (entry.customerEmail && !over) {
    try {
      await sendStaffCancellation({
        to: entry.customerEmail,
        name: customerName ?? "",
        reference,
        lessonName: entry.lessonName ?? "Termin",
        slug: entry.lessonSlug,
        startsAt,
      });
      mail = "ja";
    } catch (error) {
      mail = "fehler";
      console.error("Absagemail konnte nicht versendet werden:", error);
    }
  }
  if (!over) {
    await notifyStaff(
      staffId,
      { kind: "abgesagt", lessonName: entry.lessonName ?? "Termin", customerName, startsAt: [startsAt] },
      user.id,
    );
  }
  return { outcome: "abgesagt", reference, customerName, customerPhone, startsAt, mail };
}
