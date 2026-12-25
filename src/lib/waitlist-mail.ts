import "server-only";
import { env } from "./env";
import { escapeHtml, mailLayout, sendMail } from "./mail";
import { site } from "./site";
import { formatDayLong } from "./time";

/**
 * Kurzfristig ist ein Kursplatz frei geworden. Online lässt sich der Kurs in
 * der Vorlaufzeit nicht mehr buchen, das Team kann aber noch eintragen —
 * deshalb mit der Telefonnummer statt mit dem Knopf zur Buchung.
 */
export async function sendWaitlistCallUs(details: {
  to: string;
  name: string;
  lessonName: string;
  day: string;
  time: string;
  seatsFree: number;
  removeToken: string;
}): Promise<void> {
  const when = `${formatDayLong(details.day)}, ${details.time} Uhr`;
  const removeUrl = `${env.appUrl}/warteliste/austragen/${details.removeToken}`;
  const seats = details.seatsFree === 1 ? "Ein Platz ist" : `${details.seatsFree} Plätze sind`;
  const explain =
    "Online lässt sich dieser Kurs so kurzfristig nicht mehr buchen. Ruf uns an, dann tragen wir dich ein. Diese Mail geht an alle auf der Warteliste, wer zuerst anruft, bekommt den Platz.";

  const text = [
    `Hallo ${details.name}`,
    "",
    `${seats} kurzfristig frei geworden: ${details.lessonName} am ${when}.`,
    "",
    explain,
    "",
    `Telefon: ${site.contact.phone}`,
    "",
    "Nicht mehr interessiert? Von der Warteliste streichen:",
    removeUrl,
  ].join("\n");

  const html = mailLayout(
    "Kurzfristig ist ein Platz frei",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 6px;font-weight:700;">${escapeHtml(details.lessonName)}</p>
<p style="margin:0 0 20px;">${escapeHtml(when)}</p>
<p style="margin:0 0 20px;color:#515052;">${escapeHtml(seats)} frei geworden. ${escapeHtml(explain)}</p>
<p style="margin:0 0 20px;">
  <a href="tel:${escapeHtml(site.contact.phoneHref)}" style="display:inline-block;background:#FF312E;color:#000103;text-decoration:none;font-weight:700;padding:13px 22px;">${escapeHtml(site.contact.phone)} anrufen</a>
</p>
<p style="margin:0;color:#515052;font-size:14px;">Nicht mehr interessiert? <a href="${escapeHtml(removeUrl)}" style="color:#FF312E;font-weight:700;text-decoration:none;">Von der Warteliste streichen</a></p>`,
  );

  await sendMail({
    to: details.to,
    subject: `Kurzfristig frei: ${details.lessonName} am ${formatDayLong(details.day)}`,
    text,
    html,
  });
}
