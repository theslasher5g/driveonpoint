import { and, eq, gte, isNotNull, ne, or } from "drizzle-orm";
import { bookingTimes } from "@/lib/booking";
import { bookingParts, COURSE_MAX_OFFSET, partLabel } from "@/lib/course-parts";
import { db } from "@/lib/db";
import { bookings, lessonTypes, staff } from "@/lib/db/schema";
import { buildCalendar, type CalendarEntry } from "@/lib/ics";
import { consume } from "@/lib/rate-limit";
import { clientIp } from "@/lib/request";
import { site } from "@/lib/site";

export const dynamic = "force-dynamic";

/**
 * Kalender-Abonnement für Google, Apple und Outlook.
 *
 * Diese Adresse muss ohne Anmeldung erreichbar sein — Kalenderdienste
 * bringen keine Cookies mit. Der lange Zufallstoken im Pfad ist deshalb der
 * einzige Nachweis; er lässt sich im Team-Bereich jederzeit erneuern.
 *
 * Personendaten der Kundschaft bleiben absichtlich knapp: im Kalender steht
 * nur der Vorname und die Telefonnummer, nicht der volle Name oder die
 * Mailadresse — für unterwegs reicht das, um die Person zuzuordnen und
 * anzurufen. Diese Angaben landen damit trotzdem im Kalenderdienst der
 * Fahrlehrperson (Google, Outlook, Apple); siehe Datenschutzerklärung.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ token: string }> },
) {
  const { token } = await context.params;
  const raw = token.replace(/\.ics$/i, "");

  if (raw.length < 20 || raw.length > 100) {
    return new Response("Nicht gefunden", { status: 404 });
  }

  // Bremst das Durchprobieren von Token.
  const ip = await clientIp();
  const verdict = await consume(`kalender:${ip}`, 120, 3600);
  if (!verdict.ok) {
    return new Response("Zu viele Anfragen", {
      status: 429,
      headers: { "Retry-After": String(verdict.retryAfterSeconds) },
    });
  }

  const [owner] = await db
    .select({
      id: staff.id,
      name: staff.name,
      active: staff.active,
      mustChangePassword: staff.mustChangePassword,
    })
    .from(staff)
    .where(eq(staff.calendarToken, raw))
    .limit(1);

  // Solange nur das Startpasswort gilt, bleibt wie im Team-Bereich alles zu:
  // „Mein Konto“ liesse sich damit öffnen und der Link dort abschreiben.
  if (!owner || !owner.active || owner.mustChangePassword) {
    return new Response("Nicht gefunden", { status: 404 });
  }

  // Vergangenes interessiert im Abonnement nicht und bläht die Datei auf.
  const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);

  const rows = await db
    .select({
      id: bookings.id,
      reference: bookings.reference,
      ...bookingTimes,
      status: bookings.status,
      updatedAt: bookings.updatedAt,
      lessonName: lessonTypes.name,
      customerName: bookings.customerName,
      customerPhone: bookings.customerPhone,
    })
    .from(bookings)
    .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
    .where(
      and(
        eq(bookings.staffId, owner.id),
        // Auch laufende Kurse, deren 1. Kurstag schon länger zurückliegt:
        // sonst verschwände der letzte Abend aus dem Handykalender.
        or(
          gte(bookings.startsAt, since),
          and(
            isNotNull(bookings.secondStartsAt),
            gte(bookings.startsAt, new Date(since.getTime() - (COURSE_MAX_OFFSET + 1) * 24 * 60 * 60 * 1000)),
          ),
        ),
        // Unbestätigte Online-Buchungen erst, wenn der Link geklickt ist —
        // sonst stünde im Handykalender ein Termin, der eine Stunde später
        // ersatzlos verschwindet.
        ne(bookings.status, "angefragt"),
      ),
    );

  const entries: CalendarEntry[] = rows.flatMap((row) => {
    const firstName = row.customerName?.trim().split(/\s+/)[0];
    const contact = [firstName, row.customerPhone].filter(Boolean).join(" · ");
    // Ein Kurs über mehrere Tage ergibt einen Kalendereintrag je Tag.
    const parts = bookingParts(row);
    return parts.map((part, index) => {
      const label = partLabel(index, parts.length);
      return {
        uid: `${row.id}${index > 0 ? `-${index + 1}` : ""}@${site.domain}`,
        startsAt: part.startsAt,
        endsAt: part.endsAt,
        title: `${row.lessonName ?? "Termin"}${label && `, ${label}`} — ${row.reference}`,
        description: contact
          ? `${contact}\nWeitere Details im Team-Bereich von ${site.name}.`
          : `Details im Team-Bereich von ${site.name}.`,
        cancelled: row.status === "abgesagt",
        updatedAt: row.updatedAt,
      };
    });
  });

  return new Response(buildCalendar(`${site.name} — ${owner.name}`, entries), {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": `inline; filename="driveonpoint.ics"`,
      "Cache-Control": "private, max-age=600",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
