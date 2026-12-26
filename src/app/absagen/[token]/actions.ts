"use server";

import { and, eq, gt, ne } from "drizzle-orm";
import { redirect } from "next/navigation";
import { record } from "@/lib/audit";
import { cancellationIsChargeable } from "@/lib/booking";
import { sendCancellationNotification } from "@/lib/booking-mail";
import { db } from "@/lib/db";
import { bookings, lessonTypes } from "@/lib/db/schema";
import { isLinkToken } from "@/lib/form-input";
import { notifyStaff } from "@/lib/staff-notify";
import { consume } from "@/lib/rate-limit";
import { clientIp } from "@/lib/request";
import { notifyWaitlist } from "@/lib/waitlist";

/**
 * Absage über den Link aus der Bestätigungsmail.
 *
 * Der Token ist der einzige Nachweis, deshalb wird er nur mit dem Termin
 * zusammen abgefragt und nach der Absage entwertet: ein zweites Mal soll
 * derselbe Link nichts mehr auslösen.
 */
export async function cancelBookingAction(formData: FormData): Promise<void> {
  const token = String(formData.get("token") ?? "");
  if (!isLinkToken(token)) redirect("/");

  const outcome = await cancelByToken(token);
  // Nur wer wirklich abgesagt hat, liest "Termin ist abgesagt". Sonst zurück
  // zur Seite des Links: sie zeigt, wie es um den Termin steht.
  if (outcome === "erledigt") redirect("/absagen/erledigt");
  redirect(outcome === "unveraendert" ? `/absagen/${token}` : `/absagen/${token}?fehler=${outcome}`);
}

type Outcome = "erledigt" | "unveraendert" | "zu-viele-anfragen" | "technisch";

async function cancelByToken(token: string): Promise<Outcome> {
  try {
    const ip = await clientIp();
    const verdict = await consume(`absage:${ip}`, 20, 3600);
    if (!verdict.ok) return "zu-viele-anfragen";

    const cancelled = await cancel(token);
    if (!cancelled) return "unveraendert";
    await announce(cancelled);
    return "erledigt";
  } catch (error) {
    console.error("Absage ist fehlgeschlagen:", error);
    return "technisch";
  }
}

async function cancel(token: string) {
  const now = new Date();
  const [cancelled] = await db
    .update(bookings)
    .set({
      status: "abgesagt",
      cancelledBy: "kundschaft",
      cancelToken: `abgesagt:${crypto.randomUUID()}`,
      cancelledAt: now,
      updatedAt: now,
    })
    // Nur ein noch stehender Termin: hat die Fahrschule ihn schon abgesagt
    // (einzeln oder als ganzen Kurs), bleibt der Link zwar gültig, darf die
    // Absage aber nicht überschreiben — sonst stünde sie danach als Absage
    // der Kundschaft da, mit neuem Zeitpunkt, und die Buchhaltung führte sie
    // unter 24 h als verrechenbaren Ausfall.
    .where(
      and(
        eq(bookings.cancelToken, token),
        ne(bookings.status, "abgesagt"),
        gt(bookings.startsAt, now),
      ),
    )
    .returning({
      reference: bookings.reference,
      startsAt: bookings.startsAt,
      lessonTypeId: bookings.lessonTypeId,
      customerName: bookings.customerName,
      customerPhone: bookings.customerPhone,
      movedBy: bookings.movedBy,
      staffId: bookings.staffId,
    });

  return cancelled ? { ...cancelled, at: now } : null;
}

/**
 * Protokoll, Warteliste und Meldung ans Postfach. Wirft nie: die Absage steht
 * bereits, ein Mail- oder Datenbankproblem darf sie nicht als gescheitert
 * erscheinen lassen.
 */
async function announce(cancelled: NonNullable<Awaited<ReturnType<typeof cancel>>>): Promise<void> {
  try {
    await record("buchung.abgesagt", { label: "Kundschaft" }, { referenz: cancelled.reference });
    await notifyWaitlist(cancelled.lessonTypeId, cancelled.startsAt);

    const [offering] = cancelled.lessonTypeId
      ? await db
          .select({ name: lessonTypes.name })
          .from(lessonTypes)
          .where(eq(lessonTypes.id, cancelled.lessonTypeId))
          .limit(1)
      : [];

    await notifyStaff(cancelled.staffId, {
      kind: "abgesagt",
      lessonName: offering?.name ?? "Termin",
      customerName: cancelled.customerName,
      startsAt: [cancelled.startsAt],
    });
    await sendCancellationNotification({
      reference: cancelled.reference,
      lessonName: offering?.name ?? "Termin",
      startsAt: cancelled.startsAt,
      customerName: cancelled.customerName,
      customerPhone: cancelled.customerPhone,
      lateCancellation: cancellationIsChargeable(cancelled, cancelled.at),
    });
  } catch (error) {
    console.error("Absage-Benachrichtigung konnte nicht versendet werden:", error);
  }
}
