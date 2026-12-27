"use server";

import { bookingParts } from "@/lib/course-parts";
import { bookingTimes } from "@/lib/booking";
import { and, eq, gt } from "drizzle-orm";
import { redirect } from "next/navigation";
import { record } from "@/lib/audit";
import {
  sendBookingConfirmation,
  sendMultiBookingConfirmation,
  sendNewBookingNotification,
  sendNewBookingsNotification,
} from "@/lib/booking-mail";
import { db } from "@/lib/db";
import { notifyStaff } from "@/lib/staff-notify";
import { bookings, lessonTypes } from "@/lib/db/schema";
import { isLinkToken } from "@/lib/form-input";
import { consume } from "@/lib/rate-limit";
import { clientIp } from "@/lib/request";
import { removeFromWaitlist } from "@/lib/waitlist";
import { zurichDay, zurichTime } from "@/lib/time";

/**
 * Bestätigung einer Online-Buchung über den Link aus der Mail.
 *
 * Erst hier wird der Termin verbindlich: Status auf "bestaetigt", dann
 * geht die eigentliche Bestätigung mit Absagelink und Kalenderdatei an die
 * Kundschaft und die Meldung ans eigene Postfach. Die Frist wird in derselben
 * Anweisung geprüft — ist sie abgelaufen, kann der Platz inzwischen an
 * jemand anderen gegangen sein, und der Termin darf nicht mehr aufleben.
 */
export async function confirmBookingAction(formData: FormData): Promise<void> {
  const token = String(formData.get("token") ?? "");
  if (!isLinkToken(token)) redirect("/");

  const outcome = await confirmByToken(token);
  // Nichts bestätigt: schon erledigt, abgelaufen oder ein falscher Link.
  // Die Seite hinter demselben Link zeigt, welcher Fall es ist.
  if (typeof outcome === "string") redirect(`/bestaetigen/${token}?fehler=${outcome}`);
  if (outcome.length === 0) redirect(`/bestaetigen/${token}`);

  let references = outcome.map((entry) => entry.reference);
  try {
    references = await announce(outcome);
  } catch (error) {
    // Bestätigt ist bestätigt: was danach schiefgeht, darf nicht als
    // gescheiterte Buchung erscheinen.
    console.error("Nach der Bestätigung ging etwas schief:", error);
  }

  redirect(
    `/buchen/bestaetigt?${references.map((entry) => `ref=${encodeURIComponent(entry)}`).join("&")}`,
  );
}

async function confirmByToken(token: string) {
  try {
    const ip = await clientIp();
    const verdict = await consume(`bestaetigung:${ip}`, 20, 3600);
    if (!verdict.ok) return "zu-viele-anfragen" as const;
    return await confirm(token);
  } catch (error) {
    console.error("Bestätigung ist fehlgeschlagen:", error);
    return "technisch" as const;
  }
}

async function confirm(token: string) {
  const now = new Date();
  return db
    .update(bookings)
    .set({ status: "bestaetigt", confirmedAt: now, confirmExpiresAt: null, updatedAt: now })
    .where(
      and(
        eq(bookings.confirmToken, token),
        eq(bookings.status, "angefragt"),
        gt(bookings.confirmExpiresAt, now),
      ),
    )
    .returning({
      reference: bookings.reference,
      cancelToken: bookings.cancelToken,
      ...bookingTimes,
      lessonTypeId: bookings.lessonTypeId,
      staffId: bookings.staffId,
      priceRappen: bookings.priceRappen,
      customerName: bookings.customerName,
      customerEmail: bookings.customerEmail,
      customerPhone: bookings.customerPhone,
      customerNote: bookings.customerNote,
    });
}

/** Warteliste, Protokoll und beide Mails. Liefert die Referenzen in zeitlicher Reihenfolge. */
async function announce(confirmed: Awaited<ReturnType<typeof confirm>>): Promise<string[]> {
  confirmed.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());

  // Wer den Kurs jetzt gebucht hat, steht nicht mehr auf dessen Warteliste.
  for (const entry of confirmed) {
    await removeFromWaitlist(entry.lessonTypeId, entry.startsAt, entry.customerEmail);
  }
  const first = confirmed[0];

  await record(
    "buchung.bestaetigt",
    { label: "Kundschaft" },
    { referenzen: confirmed.map((entry) => entry.reference).join(", ") },
  );

  const [offering] = first.lessonTypeId
    ? await db
        .select({
          name: lessonTypes.name,
          durationMinutes: lessonTypes.durationMinutes,
          capacity: lessonTypes.capacity,
          slug: lessonTypes.slug,
        })
        .from(lessonTypes)
        .where(eq(lessonTypes.id, first.lessonTypeId))
        .limit(1)
    : [];
  const lessonName = offering?.name ?? "Termin";
  const durationMinutes = offering?.durationMinutes ?? 45;
  // Ohne Angebot (gelöscht) im Zweifel als Einzellektion behandeln — das
  // zeigt "wird telefonisch vereinbart" statt einer erfundenen Adresse.
  const capacity = offering?.capacity ?? 1;

  const appointments = confirmed.map((entry) => ({
    day: zurichDay(entry.startsAt),
    time: zurichTime(entry.startsAt),
    reference: entry.reference,
    cancelToken: entry.cancelToken,
    // Kurse: mit Ende und allen Kurstagen in Mail und Kalenderdatei.
    ...(capacity > 1 ? { parts: bookingParts(entry) } : {}),
  }));

  // Ein Mailproblem darf die Bestätigung nicht zurücknehmen — die Seite
  // danach zeigt die Referenzen ohnehin an.
  if (first.customerEmail) {
    try {
      if (appointments.length === 1) {
        await sendBookingConfirmation({
          to: first.customerEmail,
          name: first.customerName ?? "",
          ...appointments[0],
          lessonName,
          durationMinutes,
          priceRappen: first.priceRappen,
          capacity,
          slug: offering?.slug,
        });
      } else {
        await sendMultiBookingConfirmation({
          to: first.customerEmail,
          name: first.customerName ?? "",
          lessonName,
          durationMinutes,
          priceRappen: first.priceRappen,
          booked: appointments,
          failedCount: 0,
        });
      }
    } catch (error) {
      console.error("Bestätigungsmail konnte nicht versendet werden:", error);
    }
  }

  try {
    const customer = {
      customerName: first.customerName ?? "",
      customerEmail: first.customerEmail ?? "",
      customerPhone: first.customerPhone ?? "",
      customerNote: first.customerNote ?? undefined,
    };
    if (appointments.length === 1) {
      await sendNewBookingNotification({ ...appointments[0], lessonName, ...customer });
    } else {
      await sendNewBookingsNotification({ lessonName, booked: appointments, ...customer });
    }
  } catch (error) {
    console.error("Benachrichtigung ans Postfach konnte nicht versendet werden:", error);
  }

  // Eine Serie kann auf mehrere Personen verteilt sein: je eine Mail.
  for (const staffId of new Set(confirmed.map((entry) => entry.staffId))) {
    const own = confirmed.filter((entry) => entry.staffId === staffId);
    await notifyStaff(staffId, {
      kind: "neu",
      lessonName,
      customerName: first.customerName,
      startsAt: own.map((entry) => entry.startsAt),
      ...(capacity > 1 ? { parts: bookingParts(own[0]) } : {}),
    });
  }

  return appointments.map((entry) => entry.reference);
}
