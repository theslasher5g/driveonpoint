"use server";

import { eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { record } from "@/lib/audit";
import { moveBooking } from "@/lib/booking";
import { sendRescheduleConfirmation, sendRescheduleNotification } from "@/lib/booking-mail";
import { db } from "@/lib/db";
import { notifyStaff } from "@/lib/staff-notify";
import { staff } from "@/lib/db/schema";
import { env } from "@/lib/env";
import { isDayParam, isTimeParam, isLinkToken } from "@/lib/form-input";
import { consume } from "@/lib/rate-limit";
import { clientIp, hashIp } from "@/lib/request";
import { bookingForToken, movableSlots, stillMovable } from "@/lib/self-reschedule";
import { notifyWaitlist, removeFromWaitlist } from "@/lib/waitlist";

export type SelfRescheduleState = { error?: string };

export async function selfRescheduleAction(
  _previous: SelfRescheduleState,
  formData: FormData,
): Promise<SelfRescheduleState> {
  const token = String(formData.get("token") ?? "");
  const tag = String(formData.get("tag") ?? "");
  const zeit = String(formData.get("zeit") ?? "");
  if (!isDayParam(tag) || !isTimeParam(zeit)) {
    return { error: "Bitte wähle eine Zeit aus der Liste." };
  }
  if (!isLinkToken(token)) return { error: "Dieser Termin lässt sich nicht mehr verschieben." };

  const ip = await clientIp();
  const verdict = await consume(`verschieben:${ip}`, 20, 3600);
  if (!verdict.ok) return { error: "Zu viele Versuche. Bitte versuche es in einer Stunde erneut." };

  const booking = await bookingForToken(token);
  if (!booking || booking.status !== "bestaetigt") {
    return { error: "Dieser Termin lässt sich nicht mehr verschieben." };
  }
  if (!stillMovable(booking.startsAt)) {
    return { error: "Weniger als 24 Stunden vor dem Termin geht das nur noch telefonisch." };
  }

  const slot = (await movableSlots(booking)).find((entry) => entry.day === tag && entry.time === zeit);
  if (!slot) return { error: "Diese Zeit ist nicht mehr frei. Bitte wähle eine andere." };

  const staffId =
    booking.staffId && slot.staffIds.includes(booking.staffId) ? booking.staffId : slot.staffIds[0];
  const moved = await moveBooking({
    bookingId: booking.id,
    lessonType: booking.lessonType,
    staffId,
    startsAt: slot.startsAt,
    parts: slot.parts,
    retentionDays: env.retentionDays,
    movedBy: "kundschaft",
    expectedStartsAt: booking.startsAt,
  });
  if ("error" in moved) return { error: moved.error };

  // Kurs: beim alten Termin ist ein Platz frei, beim neuen steht die Person
  // nicht mehr auf der Warteliste.
  await notifyWaitlist(booking.lessonType.id, booking.startsAt, true);
  await removeFromWaitlist(booking.lessonType.id, slot.startsAt, booking.customerEmail, booking.customerPhone);

  await record("buchung.selbst-verschoben", { label: "Kundschaft" }, {
    referenz: booking.reference,
    auf: `${tag} ${zeit}`,
    adresse: hashIp(ip),
  });

  const [newStaff] =
    staffId !== booking.staffId
      ? await db.select({ name: staff.name }).from(staff).where(eq(staff.id, staffId)).limit(1)
      : [{ name: booking.staffName }];

  try {
    if (booking.customerEmail) {
      await sendRescheduleConfirmation({
        to: booking.customerEmail,
        name: booking.customerName ?? "",
        reference: booking.reference,
        cancelToken: booking.cancelToken,
        lessonName: booking.lessonType.name,
        day: tag,
        time: zeit,
        previousStartsAt: booking.startsAt,
        durationMinutes: booking.lessonType.durationMinutes,
        capacity: booking.lessonType.capacity,
        byCustomer: true,
        ...(booking.lessonType.capacity > 1 ? { parts: slot.parts } : {}),
      });
    }
  } catch (error) {
    console.error("Bestätigung zum Verschieben konnte nicht versendet werden:", error);
  }
  try {
    await sendRescheduleNotification({
      reference: booking.reference,
      lessonName: booking.lessonType.name,
      previousStartsAt: booking.startsAt,
      startsAt: slot.startsAt,
      customerName: booking.customerName,
      customerPhone: booking.customerPhone,
      staffName: newStaff?.name ?? null,
    });
  } catch (error) {
    console.error("Meldung zum Verschieben konnte nicht versendet werden:", error);
  }

  const notice = {
    lessonName: booking.lessonType.name,
    customerName: booking.customerName,
    ...(booking.lessonType.capacity > 1 ? { parts: slot.parts } : {}),
  };
  if (staffId === booking.staffId) {
    await notifyStaff(staffId, {
      kind: "verschoben",
      ...notice,
      startsAt: [slot.startsAt],
      previousStartsAt: booking.startsAt,
    });
  } else {
    // Zur neuen Zeit übernimmt jemand anders: für die eine Person fällt der
    // Termin weg, für die andere kommt er dazu.
    await notifyStaff(booking.staffId, {
      kind: "abgesagt",
      lessonName: notice.lessonName,
      customerName: notice.customerName,
      startsAt: [booking.startsAt],
    });
    await notifyStaff(staffId, { kind: "neu", ...notice, startsAt: [slot.startsAt] });
  }

  redirect(`/verschieben/${token}?verschoben=1`);
}
