import "server-only";
import { partLabel, singlePart, type SlotPart } from "./course-parts";
import { env } from "./env";
import { buildInvite } from "./ics";
import { escapeHtml, mailLayout, sendMail, type Mail } from "./mail";
import { FABER_PIN_HINT, NOTHILFE_SLUG } from "./nothilfe";
import { telHref } from "./phone";
import { site } from "./site";
import { formatDayLong, formatDayShort, formatPrice, zurichDay, zurichTime, zurichToInstant } from "./time";

/**
 * Fahrstunden und Schnupperstunden werden abgeholt: die Fahrlehrperson ruft
 * vorher an und vereinbart telefonisch, wo. VKU und Nothilfekurs finden
 * dagegen an einem festen Kursort statt. `capacity` unterscheidet die
 * beiden zuverlässig — mehr als ein Platz heisst Kurs, nicht Einzellektion.
 */
function isPickup(capacity: number): boolean {
  return capacity <= 1;
}

function meetingPointLines(capacity: number): string[] {
  if (isPickup(capacity)) {
    return [
      "Treffpunkt: wird telefonisch vereinbart",
      "Deine Fahrlehrperson kontaktiert dich vor der Lektion, um einen Treffpunkt mit dir zu vereinbaren.",
    ];
  }
  return [`Kursort: ${site.contact.street}, ${site.contact.zip} ${site.contact.city}`];
}

function meetingPointHtml(capacity: number): string {
  if (isPickup(capacity)) {
    return `<p style="margin:0 0 8px;font-weight:700;">Treffpunkt</p>
<p style="margin:0 0 20px;color:#515052;">Deine Fahrlehrperson kontaktiert dich vor der Lektion, um einen Treffpunkt mit dir zu vereinbaren.</p>`;
  }
  return `<p style="margin:0 0 8px;font-weight:700;">Kursort</p>
<p style="margin:0 0 20px;color:#515052;">${escapeHtml(site.contact.street)}, ${escapeHtml(site.contact.zip)} ${escapeHtml(site.contact.city)}</p>`;
}

/** Was zum Termin mitkommen muss. Bisher nur beim Nothilfekurs die FABER-PIN. */
function bringLines(slug: string | null | undefined): string[] {
  return slug === NOTHILFE_SLUG ? [FABER_PIN_HINT, ""] : [];
}

function bringHtml(slug: string | null | undefined): string {
  if (slug !== NOTHILFE_SLUG) return "";
  return `<p style="margin:0 0 8px;font-weight:700;">Mitbringen</p>
<p style="margin:0 0 20px;color:#515052;">${escapeHtml(FABER_PIN_HINT)}</p>`;
}

/** Nur ein Kursort taugt als Kalender-Ort; ein Treffpunkt steht erst nach dem Anruf fest. */
function meetingPointLocation(capacity: number): string | undefined {
  return isPickup(capacity)
    ? undefined
    : `${site.contact.street}, ${site.contact.zip} ${site.contact.city}`;
}

/**
 * Kurse dauern, wie sie eingetragen sind, und gehen manchmal über mehrere
 * Tage (VKU an vier Tagen, Nothelfer Freitag und Samstag). Ohne diese Angabe
 * gilt die feste Dauer des Angebots, wie bei einer Fahrstunde.
 */
export type CourseParts = { parts?: SlotPart[] };

/** "Montag, 28. September 2026, 18:00–20:00 Uhr (1. Kurstag)" usw. */
function whenLines(startsAt: Date, { parts }: CourseParts = {}): string[] {
  if (!parts) return [`${formatDayLong(zurichDay(startsAt))}, ${zurichTime(startsAt)} Uhr`];
  return parts.map((part, index) => {
    const label = partLabel(index, parts.length);
    return `${formatDayLong(part.day)}, ${part.time}–${part.endTime} Uhr${label && ` (${label})`}`;
  });
}

/** "45 Minuten" oder "4 Kurstage" — für die Zeile "Dauer". */
function durationLabel(durationMinutes: number, { parts }: CourseParts = {}): string {
  if (parts && parts.length > 1) return `${parts.length} Kurstage`;
  const minutes = parts
    ? Math.round((parts[0].endsAt.getTime() - parts[0].startsAt.getTime()) / 60_000)
    : durationMinutes;
  return minutes % 60 === 0 && minutes >= 120 ? `${minutes / 60} Stunden` : `${minutes} Minuten`;
}

/**
 * Kalenderdatei für die Bestätigung. Die UID hängt an der Referenz, damit
 * ein zweites Öffnen desselben Anhangs den Eintrag ersetzt statt ihn zu
 * verdoppeln.
 */
function calendarAttachment(
  appointments: ({ day: string; time: string; reference: string; cancelToken: string } & CourseParts)[],
  lessonName: string,
  durationMinutes: number,
  location: string | undefined,
): NonNullable<Mail["attachments"]> {
  const now = new Date();
  // Ein Kurs über mehrere Tage ergibt einen Kalendereintrag je Tag.
  const parts = appointments.flatMap((entry) => {
    const startsAt = zurichToInstant(entry.day, entry.time);
    const days = entry.parts ?? [singlePart(startsAt, new Date(startsAt.getTime() + durationMinutes * 60_000))];
    return days.map((part, index) => {
      const label = partLabel(index, days.length);
      return {
        entry,
        uid: `${entry.reference}${index > 0 ? `-${index + 1}` : ""}@${site.domain}`,
        startsAt: part.startsAt,
        endsAt: part.endsAt,
        suffix: label && ` (${label})`,
      };
    });
  });
  const ics = buildInvite(
    parts.map(({ entry, uid, startsAt, endsAt, suffix }) => {
      return {
        uid,
        startsAt,
        endsAt,
        title: `${lessonName}${suffix} — ${site.name}`,
        description: [
          `Referenz ${entry.reference}`,
          `Verschieben bis 24 Stunden vorher: ${env.appUrl}/verschieben/${entry.cancelToken}`,
          `Absagen bis 24 Stunden vorher kostenlos: ${env.appUrl}/absagen/${entry.cancelToken}`,
          `Fragen: ${site.contact.phone}`,
        ].join("\n"),
        location,
        cancelled: false,
        updatedAt: now,
        alarmMinutesBefore: 60,
      };
    }),
  );
  const name = appointments.length === 1 ? `termin-${appointments[0].reference}` : "termine";
  return [
    {
      filename: `${name.toLowerCase()}.ics`,
      content: ics,
      contentType: "text/calendar; charset=utf-8; method=PUBLISH",
    },
  ];
}

/**
 * Bestätigungsmail für einen neuen Termin.
 *
 * Gemeinsam für die öffentliche Buchung und das manuelle Erfassen im
 * Team-Bereich (etwa nach einem Telefonanruf) — beide legen denselben
 * Termin an und die Kundschaft soll dieselbe Bestätigung bekommen, egal
 * auf welchem Weg der Termin entstanden ist.
 */
export async function sendBookingConfirmation(details: {
  to: string;
  name: string;
  reference: string;
  cancelToken: string;
  lessonName: string;
  day: string;
  time: string;
  durationMinutes: number;
  priceRappen: number;
  /** Ein Platz oder mehrere — entscheidet zwischen Treffpunkt und Kursort. */
  capacity: number;
  /** Kürzel des Angebots, für den Hinweis zum Mitbringen. */
  slug?: string | null;
} & CourseParts): Promise<void> {
  const startsAt = zurichToInstant(details.day, details.time);
  const when = whenLines(startsAt, details);
  const duration = durationLabel(details.durationMinutes, details);
  const cancelUrl = `${env.appUrl}/absagen/${details.cancelToken}`;
  const moveUrl = `${env.appUrl}/verschieben/${details.cancelToken}`;

  const text = [
    `Hallo ${details.name}`,
    "",
    `Dein Termin bei ${site.name} ist eingetragen:`,
    "",
    details.lessonName,
    ...when,
    `Dauer: ${duration}`,
    `Preis: CHF ${formatPrice(details.priceRappen)}`,
    `Referenz: ${details.reference}`,
    "",
    ...meetingPointLines(details.capacity),
    "",
    ...bringLines(details.slug),
    "Verschieben oder absagen geht bis 24 Stunden vorher kostenlos:",
    `Verschieben: ${moveUrl}`,
    `Absagen: ${cancelUrl}`,
    "",
    `Fragen? ${site.contact.phone}`,
    "",
    `${site.legalName}, ${site.contact.street}, ${site.contact.zip} ${site.contact.city}`,
  ].join("\n");

  const html = mailLayout(
    "Dein Termin ist eingetragen",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:0 0 20px;">
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;width:38%;">Angebot</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-weight:700;">${escapeHtml(details.lessonName)}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Termin</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-weight:700;">${when.map(escapeHtml).join("<br>")}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Dauer</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;">${escapeHtml(duration)}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Preis</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;">CHF ${formatPrice(details.priceRappen)}</td></tr>
  <tr><td style="padding:10px 0;font-size:14px;color:#515052;">Referenz</td>
      <td style="padding:10px 0;font-weight:700;">${escapeHtml(details.reference)}</td></tr>
</table>
${meetingPointHtml(details.capacity)}
${bringHtml(details.slug)}
<p style="margin:0 0 20px;">
  <a href="${escapeHtml(moveUrl)}" style="display:inline-block;background:#FF312E;color:#000103;text-decoration:none;font-weight:700;padding:13px 22px;margin:0 8px 8px 0;">Termin verschieben</a>
  <a href="${escapeHtml(cancelUrl)}" style="display:inline-block;border:2px solid #000103;color:#000103;text-decoration:none;font-weight:700;padding:11px 20px;margin:0 0 8px;">Termin absagen</a>
</p>
<p style="margin:0;color:#515052;font-size:14px;">Verschieben und absagen sind bis 24 Stunden vor Beginn kostenlos. Den Termin für deinen Kalender findest du im Anhang. Fragen beantworten wir unter ${escapeHtml(site.contact.phone)}.</p>`,
  );

  await sendMail({
    to: details.to,
    subject: `Termin bestätigt — ${details.reference}`,
    text,
    html,
    attachments: calendarAttachment(
      [details],
      details.lessonName,
      details.durationMinutes,
      meetingPointLocation(details.capacity),
    ),
  });
}

/**
 * Benachrichtigung ans eigene Postfach bei einer neuen Online-Buchung.
 *
 * Nur für den öffentlichen Buchungsweg: trägt jemand aus dem Team selbst
 * einen Termin ein (Anruf, Laufkundschaft), weiss die Person es bereits —
 * eine Mail darüber wäre nur Rauschen. Hier dagegen entsteht der Termin
 * ohne dass das Team etwas davon mitbekommt, ausser es prüft den Kalender.
 */
export async function sendNewBookingNotification(details: {
  reference: string;
  lessonName: string;
  day: string;
  time: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  customerNote?: string;
} & CourseParts): Promise<void> {
  const when = whenLines(zurichToInstant(details.day, details.time), details);

  const text = [
    `Neue Online-Buchung: ${details.lessonName}`,
    ...when,
    "",
    `Name: ${details.customerName}`,
    `Telefon: ${details.customerPhone}`,
    `Mail: ${details.customerEmail}`,
    ...(details.customerNote ? [`Bemerkung: ${details.customerNote}`] : []),
    "",
    `Referenz: ${details.reference}`,
  ].join("\n");

  const html = mailLayout(
    "Neue Online-Buchung",
    `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:0 0 20px;">
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;width:38%;">Angebot</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-weight:700;">${escapeHtml(details.lessonName)}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Termin</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-weight:700;">${when.map(escapeHtml).join("<br>")}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Name</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;">${escapeHtml(details.customerName)}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Telefon</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;"><a href="${escapeHtml(telHref(details.customerPhone))}">${escapeHtml(details.customerPhone)}</a></td></tr>
  <tr><td style="padding:10px 0;${details.customerNote ? "border-bottom:1px solid #D6D6D2;" : ""}font-size:14px;color:#515052;">Mail</td>
      <td style="padding:10px 0;${details.customerNote ? "border-bottom:1px solid #D6D6D2;" : ""}"><a href="mailto:${escapeHtml(details.customerEmail)}">${escapeHtml(details.customerEmail)}</a></td></tr>
  ${
    details.customerNote
      ? `<tr><td style="padding:10px 0;font-size:14px;color:#515052;">Bemerkung</td>
      <td style="padding:10px 0;">${escapeHtml(details.customerNote)}</td></tr>`
      : ""
  }
</table>
<p style="margin:0;color:#515052;font-size:14px;">Referenz ${escapeHtml(details.reference)} — steht bereits im Kalender.</p>`,
  );

  await sendMail({
    to: site.contact.email,
    subject: `Neue Buchung — ${details.reference}`,
    text,
    html,
  });
}

/**
 * Meldung ans eigene Postfach, wenn die Kundschaft über den Link aus der
 * Bestätigung absagt. Ohne sie fiel eine Absage erst auf, wenn jemand den
 * Kalender öffnete — im schlechtesten Fall stand die Fahrlehrerin schon
 * am Treffpunkt. Kurzfristige Absagen (unter 24 Stunden) sind laut AGB
 * verrechenbar und werden deshalb eigens markiert.
 */
export async function sendCancellationNotification(details: {
  reference: string;
  lessonName: string;
  startsAt: Date;
  customerName: string | null;
  customerPhone: string | null;
  lateCancellation: boolean;
}): Promise<void> {
  const when = `${formatDayLong(zurichDay(details.startsAt))}, ${zurichTime(details.startsAt)} Uhr`;
  const late = details.lateCancellation
    ? "Kurzfristig: weniger als 24 Stunden vor Beginn, laut AGB verrechenbar."
    : "Mehr als 24 Stunden vorher, kostenlos.";

  const text = [
    `Abgesagt: ${details.lessonName}`,
    when,
    "",
    `Name: ${details.customerName ?? "—"}`,
    `Telefon: ${details.customerPhone ?? "—"}`,
    "",
    late,
    `Referenz: ${details.reference}`,
  ].join("\n");

  const html = mailLayout(
    "Termin von der Kundschaft abgesagt",
    `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:0 0 20px;">
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;width:38%;">Angebot</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-weight:700;">${escapeHtml(details.lessonName)}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Termin</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-weight:700;">${escapeHtml(when)}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Name</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;">${escapeHtml(details.customerName ?? "—")}</td></tr>
  <tr><td style="padding:10px 0;font-size:14px;color:#515052;">Telefon</td>
      <td style="padding:10px 0;">${escapeHtml(details.customerPhone ?? "—")}</td></tr>
</table>
<p style="margin:0 0 8px;font-weight:700;">${escapeHtml(late)}</p>
<p style="margin:0;color:#515052;font-size:14px;">Referenz ${escapeHtml(details.reference)} — im Kalender bereits als abgesagt markiert, der Platz ist wieder frei.</p>`,
  );

  await sendMail({
    to: site.contact.email,
    subject: `${details.lateCancellation ? "Kurzfristige Absage" : "Absage"} — ${details.reference}`,
    text,
    html,
  });
}

/**
 * Meldet der Kundschaft, dass ein Termin ausfällt, weil die zuständige
 * Fahrlehrperson die Fahrschule verlassen hat und sich niemand anders
 * Verfügbares fand. Anders als bei einer normalen Absage gibt es hier keinen
 * Ersatztermin, den wir automatisch anbieten könnten — die Person muss
 * selbst neu buchen.
 */
export async function sendRebookRequest(details: {
  to: string;
  name: string;
  reference: string;
  lessonName: string;
  day: string;
  time: string;
}): Promise<void> {
  const when = `${formatDayLong(details.day)}, ${details.time} Uhr`;
  const bookUrl = `${env.appUrl}/buchen`;

  const text = [
    `Hallo ${details.name}`,
    "",
    `Dein Termin bei ${site.name} fällt leider aus:`,
    "",
    details.lessonName,
    when,
    `Referenz: ${details.reference}`,
    "",
    "Die zuständige Fahrlehrperson ist nicht mehr bei uns, und wir konnten dafür niemanden mit",
    "freier Zeit zu genau diesem Termin finden. Es entstehen dir keine Kosten. Bitte vereinbare",
    "einen neuen Termin:",
    bookUrl,
    "",
    `Fragen? ${site.contact.phone}`,
  ].join("\n");

  const html = mailLayout(
    "Dein Termin fällt leider aus",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 16px;"><strong>${escapeHtml(details.lessonName)}</strong><br>${escapeHtml(when)}<br>Referenz: ${escapeHtml(details.reference)}</p>
<p style="margin:0 0 16px;">Die zuständige Fahrlehrperson ist nicht mehr bei uns, und wir konnten dafür niemanden mit freier Zeit zu genau diesem Termin finden. Es entstehen dir keine Kosten.</p>
<p style="margin:0 0 20px;">
  <a href="${escapeHtml(bookUrl)}" style="display:inline-block;background:#FF312E;color:#000103;text-decoration:none;font-weight:700;padding:13px 22px;">Neuen Termin wählen</a>
</p>
<p style="margin:0;color:#515052;font-size:14px;">Fragen beantworten wir unter ${escapeHtml(site.contact.phone)}.</p>`,
  );

  await sendMail({
    to: details.to,
    subject: `Termin fällt aus — ${details.reference}`,
    text,
    html,
  });
}

export type BookedAppointment = { day: string; time: string; reference: string; cancelToken: string };

/**
 * Bestätigungsmail für mehrere gleichzeitig gebuchte Fahrstunden — heute um
 * 8, 9 und 10 Uhr, oder verteilt auf mehrere Tage. Jeder Termin bleibt eine
 * eigene Buchung mit eigenem Absagelink; die Mail fasst sie nur zusammen,
 * damit die Kundschaft nicht für jeden Termin eine eigene Mail bekommt.
 */
export async function sendMultiBookingConfirmation(details: {
  to: string;
  name: string;
  lessonName: string;
  durationMinutes: number;
  priceRappen: number;
  booked: BookedAppointment[];
  failedCount: number;
}): Promise<void> {
  const totalRappen = details.priceRappen * details.booked.length;
  const sorted = [...details.booked].sort((a, b) => (a.day + a.time).localeCompare(b.day + b.time));

  const text = [
    `Hallo ${details.name}`,
    "",
    `${details.booked.length} Termine bei ${site.name} sind eingetragen:`,
    "",
    ...sorted.flatMap((b) => [
      `${formatDayLong(b.day)}, ${b.time} Uhr — ${details.lessonName} (Referenz ${b.reference})`,
      `Verschieben: ${env.appUrl}/verschieben/${b.cancelToken}`,
      `Absagen: ${env.appUrl}/absagen/${b.cancelToken}`,
      "",
    ]),
    `Gesamtpreis: CHF ${formatPrice(totalRappen)}`,
    ...(details.failedCount > 0
      ? [
          "",
          `${details.failedCount} der gewählten Termine ${details.failedCount === 1 ? "war" : "waren"} leider nicht mehr frei und ${details.failedCount === 1 ? "ist" : "sind"} nicht dabei.`,
        ]
      : []),
    "",
    // Mehrfachbuchungen gibt es nur für Fahrstunden (siehe buchen/page.tsx),
    // also immer Abholung, nie ein Kursort.
    ...meetingPointLines(1),
    "",
    "Jeder Termin lässt sich einzeln bis 24 Stunden vorher kostenlos verschieben oder absagen, über die Links oben.",
    "",
    `Fragen? ${site.contact.phone}`,
    "",
    `${site.legalName}, ${site.contact.street}, ${site.contact.zip} ${site.contact.city}`,
  ].join("\n");

  const rows = sorted
    .map(
      (b) => `<tr>
  <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-weight:700;">${escapeHtml(formatDayLong(b.day))}, ${escapeHtml(b.time)} Uhr</td>
  <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">${escapeHtml(b.reference)}</td>
  <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;text-align:right;white-space:nowrap;">
    <a href="${escapeHtml(`${env.appUrl}/verschieben/${b.cancelToken}`)}" style="color:#FF312E;font-weight:700;text-decoration:none;">Verschieben</a>
    &nbsp;·&nbsp;
    <a href="${escapeHtml(`${env.appUrl}/absagen/${b.cancelToken}`)}" style="color:#FF312E;font-weight:700;text-decoration:none;">Absagen</a>
  </td>
</tr>`,
    )
    .join("");

  const html = mailLayout(
    `${details.booked.length} Termine sind eingetragen`,
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 16px;font-weight:700;">${escapeHtml(details.lessonName)}</p>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:0 0 16px;">
${rows}
</table>
<p style="margin:0 0 20px;font-weight:700;">Gesamtpreis CHF ${formatPrice(totalRappen)}</p>
${
  details.failedCount > 0
    ? `<p style="margin:0 0 20px;color:#515052;">${details.failedCount} der gewählten Termine ${details.failedCount === 1 ? "war" : "waren"} leider nicht mehr frei und ${details.failedCount === 1 ? "ist" : "sind"} nicht dabei.</p>`
    : ""
}
${meetingPointHtml(1)}
<p style="margin:0;color:#515052;font-size:14px;">Jeder Termin lässt sich einzeln bis 24 Stunden vorher kostenlos verschieben oder absagen, über die Links in der Tabelle oben. Alle Termine für deinen Kalender findest du im Anhang. Fragen beantworten wir unter ${escapeHtml(site.contact.phone)}.</p>`,
  );

  await sendMail({
    to: details.to,
    subject: `${details.booked.length} Termine bestätigt — ${sorted[0]?.reference}`,
    text,
    html,
    attachments: calendarAttachment(sorted, details.lessonName, details.durationMinutes, meetingPointLocation(1)),
  });
}

/** Wie sendNewBookingNotification, nur für mehrere gleichzeitig gebuchte Termine. */
export async function sendNewBookingsNotification(details: {
  lessonName: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  customerNote?: string;
  booked: BookedAppointment[];
}): Promise<void> {
  const sorted = [...details.booked].sort((a, b) => (a.day + a.time).localeCompare(b.day + b.time));
  const when = sorted.map((b) => `${formatDayLong(b.day)}, ${b.time} Uhr`).join("; ");

  const text = [
    `Neue Online-Buchung: ${details.booked.length}× ${details.lessonName}`,
    when,
    "",
    `Name: ${details.customerName}`,
    `Telefon: ${details.customerPhone}`,
    `Mail: ${details.customerEmail}`,
    ...(details.customerNote ? [`Bemerkung: ${details.customerNote}`] : []),
    "",
    `Referenzen: ${sorted.map((b) => b.reference).join(", ")}`,
  ].join("\n");

  const rows = sorted
    .map(
      (b) => `<tr><td style="padding:6px 0;border-bottom:1px solid #D6D6D2;">${escapeHtml(formatDayLong(b.day))}, ${escapeHtml(b.time)} Uhr</td>
      <td style="padding:6px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">${escapeHtml(b.reference)}</td></tr>`,
    )
    .join("");

  const html = mailLayout(
    `${details.booked.length} neue Termine`,
    `<p style="margin:0 0 8px;font-weight:700;">${escapeHtml(details.lessonName)}</p>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:0 0 20px;">
${rows}
</table>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:0 0 20px;">
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;width:38%;">Name</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;">${escapeHtml(details.customerName)}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Telefon</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;"><a href="${escapeHtml(telHref(details.customerPhone))}">${escapeHtml(details.customerPhone)}</a></td></tr>
  <tr><td style="padding:10px 0;${details.customerNote ? "border-bottom:1px solid #D6D6D2;" : ""}font-size:14px;color:#515052;">Mail</td>
      <td style="padding:10px 0;${details.customerNote ? "border-bottom:1px solid #D6D6D2;" : ""}"><a href="mailto:${escapeHtml(details.customerEmail)}">${escapeHtml(details.customerEmail)}</a></td></tr>
  ${
    details.customerNote
      ? `<tr><td style="padding:10px 0;font-size:14px;color:#515052;">Bemerkung</td>
      <td style="padding:10px 0;">${escapeHtml(details.customerNote)}</td></tr>`
      : ""
  }
</table>
<p style="margin:0;color:#515052;font-size:14px;">Stehen bereits im Kalender.</p>`,
  );

  await sendMail({
    to: site.contact.email,
    subject: `Neue Buchung — ${details.booked.length} Termine`,
    text,
    html,
  });
}

/**
 * Erste Mail nach einer Online-Buchung: bitte bestätigen (Double-Opt-In).
 *
 * Erst der Klick auf den Link macht den Termin verbindlich. So landet kein
 * Termin im Kalender, den jemand mit einer fremden oder vertippten
 * Mailadresse gebucht hat — und die Bestätigung mit Absagelink und
 * Kalenderdatei geht nur an eine Adresse, die tatsächlich gelesen wird.
 */
export async function sendConfirmationRequest(details: {
  to: string;
  name: string;
  confirmToken: string;
  lessonName: string;
  appointments: ({ day: string; time: string } & CourseParts)[];
  expiresMinutes: number;
}): Promise<void> {
  const confirmUrl = `${env.appUrl}/bestaetigen/${details.confirmToken}`;
  const sorted = [...details.appointments].sort((a, b) =>
    (a.day + a.time).localeCompare(b.day + b.time),
  );
  const lines = sorted.flatMap((entry) => whenLines(zurichToInstant(entry.day, entry.time), entry));
  const several = sorted.length > 1;

  const text = [
    `Hallo ${details.name}`,
    "",
    several
      ? `Bitte bestätige deine ${sorted.length} Termine bei ${site.name}:`
      : `Bitte bestätige deinen Termin bei ${site.name}:`,
    "",
    details.lessonName,
    ...lines,
    "",
    confirmUrl,
    "",
    `Wir halten ${several ? "die Termine" : "den Termin"} ${details.expiresMinutes} Minuten für dich frei. Ohne Bestätigung ${several ? "werden sie" : "wird er"} danach wieder freigegeben.`,
    "",
    "Hast du nichts gebucht? Dann ignoriere diese Mail — es passiert nichts weiter.",
  ].join("\n");

  const html = mailLayout(
    several ? "Bitte bestätige deine Termine" : "Bitte bestätige deinen Termin",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 6px;font-weight:700;">${escapeHtml(details.lessonName)}</p>
<p style="margin:0 0 20px;">${lines.map(escapeHtml).join("<br>")}</p>
<p style="margin:0 0 20px;">
  <a href="${escapeHtml(confirmUrl)}" style="display:inline-block;background:#FF312E;color:#000103;text-decoration:none;font-weight:700;padding:13px 22px;">${several ? "Termine bestätigen" : "Termin bestätigen"}</a>
</p>
<p style="margin:0 0 12px;color:#515052;">Wir halten ${several ? "die Termine" : "den Termin"} ${details.expiresMinutes} Minuten für dich frei. Ohne Bestätigung ${several ? "werden sie" : "wird er"} danach wieder freigegeben.</p>
<p style="margin:0;color:#515052;font-size:14px;">Hast du nichts gebucht? Dann ignoriere diese Mail — es passiert nichts weiter.</p>`,
  );

  await sendMail({
    to: details.to,
    subject: several ? "Bitte bestätige deine Termine" : "Bitte bestätige deinen Termin",
    text,
    html,
  });
}

/**
 * Erinnerung vor einem weiteren Kurstag. Ohne Links zum Absagen oder
 * Verschieben: der Kurs läuft schon, und wer einen Block verpasst, muss das
 * mit der Fahrschule klären.
 */
export async function sendCourseDayReminder(details: {
  to: string;
  name: string;
  reference: string;
  lessonName: string;
  parts: SlotPart[];
  /** Welcher Kurstag ansteht, ab 0 gezählt. */
  index: number;
}): Promise<void> {
  const part = details.parts[details.index];
  const label = partLabel(details.index, details.parts.length);
  const when = `${formatDayLong(part.day)}, ${part.time}–${part.endTime} Uhr`;
  const last = details.index === details.parts.length - 1;
  const outro = `${last ? "Es ist der letzte Kurstag. " : ""}Kannst du nicht kommen, ruf uns bitte vorher an: ${site.contact.phone}`;

  await sendMail({
    to: details.to,
    subject: `Erinnerung: ${label} am ${formatDayLong(part.day)}`,
    text: [
      `Hallo ${details.name}`,
      "",
      `Bald geht es weiter mit deinem Kurs bei ${site.name}:`,
      "",
      `${details.lessonName}, ${label}`,
      when,
      `Referenz: ${details.reference}`,
      "",
      ...meetingPointLines(2),
      "",
      outro,
    ].join("\n"),
    html: mailLayout(
      `Erinnerung an den ${label}`,
      `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 6px;font-weight:700;">${escapeHtml(details.lessonName)}, ${escapeHtml(label)}</p>
<p style="margin:0 0 20px;">${escapeHtml(when)}<br><span style="color:#515052;font-size:14px;">Referenz ${escapeHtml(details.reference)}</span></p>
${meetingPointHtml(2)}
<p style="margin:0;color:#515052;">${escapeHtml(outro)}</p>`,
    ),
  });
}

/**
 * Erinnerung rund einen Tag vor dem Termin. Geht so früh raus, dass die
 * kostenlose Absage meist noch möglich ist — wer merkt, dass es nicht
 * passt, gibt den Platz frei, statt einfach nicht zu erscheinen.
 */
export async function sendBookingReminder(details: {
  to: string;
  name: string;
  reference: string;
  cancelToken: string;
  /** Von der Fahrschule verschoben: absagen ist dann jederzeit kostenlos. */
  movedBySchool?: boolean;
  lessonName: string;
  startsAt: Date;
  durationMinutes: number | null;
  /** Ein Platz oder mehrere — entscheidet zwischen Treffpunkt und Kursort. */
  capacity: number;
  /** Kürzel des Angebots, für den Hinweis zum Mitbringen. */
  slug?: string | null;
} & CourseParts): Promise<void> {
  const day = zurichDay(details.startsAt);
  const time = zurichTime(details.startsAt);
  const when = whenLines(details.startsAt, details);
  const duration =
    details.durationMinutes || details.parts
      ? durationLabel(details.durationMinutes ?? 0, details)
      : null;
  const cancelUrl = `${env.appUrl}/absagen/${details.cancelToken}`;
  const moveUrl = `${env.appUrl}/verschieben/${details.cancelToken}`;
  const deadline = new Date(details.startsAt.getTime() - 24 * 60 * 60 * 1000);
  const canMove = deadline.getTime() > Date.now();
  const freeCancellation = canMove || !!details.movedBySchool;
  const deadlineText = `${formatDayLong(zurichDay(deadline))}, ${zurichTime(deadline)} Uhr`;

  const cancelHint = canMove
    ? `Passt es doch nicht? Kostenlos verschieben oder absagen kannst du noch bis ${deadlineText}:`
    : freeCancellation
      ? "Passt dir die neue Zeit doch nicht? Weil wir den Termin verschoben haben, ist absagen kostenlos:"
      : `Für eine kostenlose Absage ist es zu kurzfristig. Kommt etwas dazwischen, ruf uns an: ${site.contact.phone}`;

  const text = [
    `Hallo ${details.name}`,
    "",
    `Kurze Erinnerung an deinen Termin bei ${site.name}:`,
    "",
    details.lessonName,
    ...when,
    ...(duration ? [`Dauer: ${duration}`] : []),
    `Referenz: ${details.reference}`,
    "",
    ...meetingPointLines(details.capacity),
    "",
    ...bringLines(details.slug),
    cancelHint,
    ...(canMove ? [`Verschieben: ${moveUrl}`] : []),
    ...(freeCancellation ? [`Absagen: ${cancelUrl}`] : []),
    "",
    `Fragen? ${site.contact.phone}`,
  ].join("\n");

  const html = mailLayout(
    "Erinnerung an deinen Termin",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 6px;font-weight:700;">${escapeHtml(details.lessonName)}</p>
<p style="margin:0 0 20px;">${when.map(escapeHtml).join("<br>")}${duration ? ` · ${escapeHtml(duration)}` : ""}<br><span style="color:#515052;font-size:14px;">Referenz ${escapeHtml(details.reference)}</span></p>
${meetingPointHtml(details.capacity)}
${bringHtml(details.slug)}
<p style="margin:0 0 ${freeCancellation ? "12" : "0"}px;color:#515052;">${escapeHtml(cancelHint)}</p>
${
  freeCancellation
    ? `<p style="margin:0;">${canMove ? `<a href="${escapeHtml(moveUrl)}" style="color:#FF312E;font-weight:700;text-decoration:none;">Termin verschieben</a>&nbsp;&nbsp;·&nbsp;&nbsp;` : ""}<a href="${escapeHtml(cancelUrl)}" style="color:#FF312E;font-weight:700;text-decoration:none;">Termin absagen</a></p>`
    : ""
}`,
  );

  await sendMail({
    to: details.to,
    subject: `Erinnerung: ${details.lessonName} am ${formatDayLong(day)}, ${time} Uhr`,
    text,
    html,
  });
}

/** Eingangsbestätigung für die Warteliste, mit Link zum Austragen. */
export async function sendWaitlistConfirmation(details: {
  to: string;
  name: string;
  lessonName: string;
  day: string;
  time: string;
  removeToken: string;
}): Promise<void> {
  const when = `${formatDayLong(details.day)}, ${details.time} Uhr`;
  const removeUrl = `${env.appUrl}/warteliste/austragen/${details.removeToken}`;

  const text = [
    `Hallo ${details.name}`,
    "",
    `Du stehst auf der Warteliste für ${details.lessonName} am ${when}.`,
    "",
    "Wird ein Platz frei, bekommst du sofort eine Mail. Wer dann zuerst bucht, hat den Platz.",
    "",
    "Brauchst du den Platz nicht mehr? Hier kannst du dich austragen:",
    removeUrl,
    "",
    `Fragen? ${site.contact.phone}`,
  ].join("\n");

  const html = mailLayout(
    "Du stehst auf der Warteliste",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 6px;font-weight:700;">${escapeHtml(details.lessonName)}</p>
<p style="margin:0 0 20px;">${escapeHtml(when)}</p>
<p style="margin:0 0 20px;color:#515052;">Wird ein Platz frei, bekommst du sofort eine Mail. Wer dann zuerst bucht, hat den Platz.</p>
<p style="margin:0;color:#515052;font-size:14px;">Brauchst du den Platz nicht mehr? <a href="${escapeHtml(removeUrl)}" style="color:#FF312E;font-weight:700;text-decoration:none;">Von der Warteliste streichen</a></p>`,
  );

  await sendMail({ to: details.to, subject: `Warteliste: ${details.lessonName}`, text, html });
}

/** Ein Platz ist frei geworden. Geht an alle auf der Warteliste. */
export async function sendWaitlistNotification(details: {
  to: string;
  name: string;
  lessonName: string;
  slug: string;
  day: string;
  time: string;
  seatsFree: number;
  removeToken: string;
}): Promise<void> {
  const when = `${formatDayLong(details.day)}, ${details.time} Uhr`;
  const bookUrl = `${env.appUrl}/buchen?angebot=${encodeURIComponent(details.slug)}&tag=${details.day}&zeit=${details.time}`;
  const removeUrl = `${env.appUrl}/warteliste/austragen/${details.removeToken}`;
  const seats = details.seatsFree === 1 ? "Ein Platz ist" : `${details.seatsFree} Plätze sind`;

  const text = [
    `Hallo ${details.name}`,
    "",
    `${seats} frei geworden: ${details.lessonName} am ${when}.`,
    "",
    "Diese Mail geht an alle auf der Warteliste. Wer zuerst bucht, bekommt den Platz:",
    bookUrl,
    "",
    "Nicht mehr interessiert? Von der Warteliste streichen:",
    removeUrl,
  ].join("\n");

  const html = mailLayout(
    "Ein Platz ist frei geworden",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 6px;font-weight:700;">${escapeHtml(details.lessonName)}</p>
<p style="margin:0 0 20px;">${escapeHtml(when)}</p>
<p style="margin:0 0 20px;color:#515052;">${escapeHtml(seats)} frei geworden. Diese Mail geht an alle auf der Warteliste, wer zuerst bucht, bekommt den Platz.</p>
<p style="margin:0 0 20px;">
  <a href="${escapeHtml(bookUrl)}" style="display:inline-block;background:#FF312E;color:#000103;text-decoration:none;font-weight:700;padding:13px 22px;">Jetzt buchen</a>
</p>
<p style="margin:0;color:#515052;font-size:14px;">Nicht mehr interessiert? <a href="${escapeHtml(removeUrl)}" style="color:#FF312E;font-weight:700;text-decoration:none;">Von der Warteliste streichen</a></p>`,
  );

  await sendMail({ to: details.to, subject: `Platz frei: ${details.lessonName} am ${formatDayLong(details.day)}`, text, html });
}

/**
 * Ein ganzer Kurstermin fällt aus. Geht an alle Angemeldeten und an alle auf
 * der Warteliste, mit dem Weg zu den nächsten Kursdaten.
 */
/**
 * Die Fahrschule sagt einen einzelnen Termin ab. Mit Knopf direkt zur
 * Buchung desselben Angebots, damit die Kundschaft gleich einen neuen
 * Termin findet, statt erst anrufen zu müssen.
 */
export async function sendStaffCancellation(details: {
  to: string;
  name: string;
  reference: string;
  lessonName: string;
  /** Angebot für den Link; fehlt es (gelöscht), führt er zur Auswahl. */
  slug: string | null;
  startsAt: Date;
}): Promise<void> {
  const when = `${formatDayLong(zurichDay(details.startsAt))}, ${zurichTime(details.startsAt)} Uhr`;
  const bookUrl = details.slug
    ? `${env.appUrl}/buchen?angebot=${encodeURIComponent(details.slug)}`
    : `${env.appUrl}/buchen`;

  const text = [
    `Hallo ${details.name}`.trim(),
    "",
    "Wir mussten deinen Termin leider absagen. Es entstehen dir keine Kosten.",
    "",
    `${details.lessonName}, ${when}`,
    `Referenz: ${details.reference}`,
    "",
    "Einen neuen Termin buchst du hier:",
    bookUrl,
    "",
    `Fragen? ${site.contact.phone}`,
  ].join("\n");

  const html = mailLayout(
    "Wir mussten deinen Termin absagen",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 16px;">Leider fällt dieser Termin aus. Es entstehen dir keine Kosten.</p>
<p style="margin:0 0 6px;font-weight:700;">${escapeHtml(details.lessonName)}</p>
<p style="margin:0 0 20px;">${escapeHtml(when)}<br><span style="color:#515052;font-size:14px;">Referenz ${escapeHtml(details.reference)}</span></p>
<p style="margin:0 0 20px;">
  <a href="${escapeHtml(bookUrl)}" style="display:inline-block;background:#FF312E;color:#000103;text-decoration:none;font-weight:700;padding:13px 22px;">Neuen Termin buchen</a>
</p>
<p style="margin:0;color:#515052;font-size:14px;">Fragen beantworten wir unter ${escapeHtml(site.contact.phone)}.</p>`,
  );

  await sendMail({ to: details.to, subject: `Termin abgesagt — ${details.reference}`, text, html });
}

export async function sendCourseCancellation(details: {
  to: string;
  name: string;
  lessonName: string;
  slug: string;
  day: string;
  time: string;
  /** Referenz der Buchung; fehlt bei Einträgen auf der Warteliste. */
  reference: string | null;
  /** Freitext aus dem Team, etwa der Grund. */
  message: string | null;
}): Promise<void> {
  const when = `${formatDayLong(details.day)}, ${details.time} Uhr`;
  const nextUrl = `${env.appUrl}/buchen?angebot=${encodeURIComponent(details.slug)}`;
  const intro = details.reference
    ? "Wir müssen deinen Kurs leider absagen. Es entstehen dir keine Kosten."
    : "Der Kurs, für den du auf der Warteliste stehst, findet nicht statt. Deinen Eintrag haben wir gelöscht.";

  const text = [
    `Hallo ${details.name}`.trim(),
    "",
    intro,
    "",
    `${details.lessonName}, ${when}`,
    ...(details.reference ? [`Referenz: ${details.reference}`] : []),
    ...(details.message ? ["", details.message] : []),
    "",
    "Die nächsten Kursdaten findest du hier:",
    nextUrl,
    "",
    `Fragen? ${site.contact.phone}`,
  ].join("\n");

  const html = mailLayout(
    details.reference ? "Dein Kurs fällt aus" : "Der Kurs findet nicht statt",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 16px;">${escapeHtml(intro)}</p>
<p style="margin:0 0 6px;font-weight:700;">${escapeHtml(details.lessonName)}</p>
<p style="margin:0 0 20px;">${escapeHtml(when)}${details.reference ? `<br><span style="color:#515052;font-size:14px;">Referenz ${escapeHtml(details.reference)}</span>` : ""}</p>
${details.message ? `<p style="margin:0 0 20px;white-space:pre-line;">${escapeHtml(details.message)}</p>` : ""}
<p style="margin:0 0 20px;">
  <a href="${escapeHtml(nextUrl)}" style="display:inline-block;background:#FF312E;color:#000103;text-decoration:none;font-weight:700;padding:13px 22px;">Nächste Kursdaten ansehen</a>
</p>
<p style="margin:0;color:#515052;font-size:14px;">Fragen beantworten wir unter ${escapeHtml(site.contact.phone)}.</p>`,
  );

  await sendMail({
    to: details.to,
    subject: `Kurs abgesagt: ${details.lessonName} am ${formatDayLong(details.day)}`,
    text,
    html,
  });
}

/**
 * Ein Termin hat eine neue Zeit — ob von der Kundschaft selbst oder vom
 * Team verschoben. Mit neuer Kalenderdatei: dieselbe UID ersetzt den alten
 * Eintrag im Kalender der Kundschaft.
 */
export async function sendRescheduleConfirmation(details: {
  to: string;
  name: string;
  reference: string;
  cancelToken: string;
  lessonName: string;
  day: string;
  time: string;
  previousStartsAt: Date;
  durationMinutes: number;
  capacity: number;
  /** Von der Kundschaft selbst verschoben oder von der Fahrschule. */
  byCustomer: boolean;
  /** Freitext aus dem Team, etwa der Grund (nur beim Verschieben durch die Fahrschule). */
  message?: string | null;
} & CourseParts): Promise<void> {
  const newStartsAt = zurichToInstant(details.day, details.time);
  const when = whenLines(newStartsAt, details).join(" und ");
  const duration = durationLabel(details.durationMinutes, details);
  const before = `${formatDayLong(zurichDay(details.previousStartsAt))}, ${zurichTime(details.previousStartsAt)} Uhr`;
  const cancelUrl = `${env.appUrl}/absagen/${details.cancelToken}`;
  const moveUrl = `${env.appUrl}/verschieben/${details.cancelToken}`;
  const intro = details.byCustomer
    ? `Dein Termin bei ${site.name} ist verschoben.`
    : `Wir mussten deinen Termin bei ${site.name} verschieben.`;
  const afterword = details.byCustomer
    ? "Verschieben oder absagen geht weiterhin bis 24 Stunden vorher kostenlos."
    : "Passt dir die neue Zeit nicht? Dann verschieben oder sag ab, kostenlos. Oder ruf uns an, wir finden etwas.";

  const text = [
    `Hallo ${details.name}`.trim(),
    "",
    intro,
    "",
    details.lessonName,
    `Neu: ${when} (${duration})`,
    `Bisher: ${before}`,
    `Referenz: ${details.reference}`,
    ...(details.message ? ["", details.message] : []),
    "",
    ...meetingPointLines(details.capacity),
    "",
    afterword,
    `Verschieben: ${moveUrl}`,
    `Absagen: ${cancelUrl}`,
    "",
    `Fragen? ${site.contact.phone}`,
  ].join("\n");

  const html = mailLayout(
    details.byCustomer ? "Dein Termin ist verschoben" : "Dein Termin wurde verschoben",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 16px;">${escapeHtml(intro)}</p>
<p style="margin:0 0 6px;font-weight:700;">${escapeHtml(details.lessonName)}</p>
<p style="margin:0 0 20px;">Neu: <strong>${escapeHtml(when)}</strong><br><span style="color:#515052;font-size:14px;">Bisher: <span style="text-decoration:line-through;">${escapeHtml(before)}</span> · Referenz ${escapeHtml(details.reference)}</span></p>
${details.message ? `<p style="margin:0 0 20px;white-space:pre-line;">${escapeHtml(details.message)}</p>` : ""}
${meetingPointHtml(details.capacity)}
<p style="margin:0 0 12px;color:#515052;">${escapeHtml(afterword)}</p>
<p style="margin:0 0 20px;"><a href="${escapeHtml(moveUrl)}" style="color:#FF312E;font-weight:700;text-decoration:none;">Termin verschieben</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="${escapeHtml(cancelUrl)}" style="color:#FF312E;font-weight:700;text-decoration:none;">Termin absagen</a></p>
<p style="margin:0;color:#515052;font-size:14px;">Den neuen Termin für deinen Kalender findest du im Anhang. Fragen beantworten wir unter ${escapeHtml(site.contact.phone)}.</p>`,
  );

  await sendMail({
    to: details.to,
    subject: `Termin verschoben — ${details.reference}`,
    text,
    html,
    attachments: calendarAttachment(
      [details],
      details.lessonName,
      details.durationMinutes,
      meetingPointLocation(details.capacity),
    ),
  });
}

/** Meldung ans eigene Postfach, wenn die Kundschaft selbst verschoben hat. */
export async function sendRescheduleNotification(details: {
  reference: string;
  lessonName: string;
  previousStartsAt: Date;
  startsAt: Date;
  customerName: string | null;
  customerPhone: string | null;
  staffName: string | null;
}): Promise<void> {
  const format = (at: Date) => `${formatDayLong(zurichDay(at))}, ${zurichTime(at)} Uhr`;

  const text = [
    `Verschoben: ${details.lessonName}`,
    `Neu: ${format(details.startsAt)}`,
    `Bisher: ${format(details.previousStartsAt)}`,
    "",
    `Name: ${details.customerName ?? "—"}`,
    `Telefon: ${details.customerPhone ?? "—"}`,
    ...(details.staffName ? [`Bei: ${details.staffName}`] : []),
    "",
    `Referenz: ${details.reference}`,
  ].join("\n");

  const html = mailLayout(
    "Termin von der Kundschaft verschoben",
    `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:0 0 20px;">
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;width:38%;">Angebot</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-weight:700;">${escapeHtml(details.lessonName)}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Neu</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-weight:700;">${escapeHtml(format(details.startsAt))}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Bisher</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;">${escapeHtml(format(details.previousStartsAt))}</td></tr>
  <tr><td style="padding:10px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Name</td>
      <td style="padding:10px 0;border-bottom:1px solid #D6D6D2;">${escapeHtml(details.customerName ?? "—")}</td></tr>
  <tr><td style="padding:10px 0;font-size:14px;color:#515052;">Telefon</td>
      <td style="padding:10px 0;">${escapeHtml(details.customerPhone ?? "—")}</td></tr>
</table>
<p style="margin:0;color:#515052;font-size:14px;">Referenz ${escapeHtml(details.reference)}${details.staffName ? ` · bei ${escapeHtml(details.staffName)}` : ""} — im Kalender bereits auf der neuen Zeit.</p>`,
  );

  await sendMail({
    to: site.contact.email,
    subject: `Verschoben — ${details.reference}`,
    text,
    html,
  });
}

/** Der Kurs, auf dessen Warteliste jemand steht, hat ein neues Datum. */
export async function sendWaitlistMoved(details: {
  to: string;
  name: string;
  lessonName: string;
  day: string;
  time: string;
  previousStartsAt: Date;
  message: string | null;
  removeToken: string;
}): Promise<void> {
  const when = `${formatDayLong(details.day)}, ${details.time} Uhr`;
  const before = `${formatDayLong(zurichDay(details.previousStartsAt))}, ${zurichTime(details.previousStartsAt)} Uhr`;
  const removeUrl = `${env.appUrl}/warteliste/austragen/${details.removeToken}`;

  const text = [
    `Hallo ${details.name}`,
    "",
    `Der Kurs, für den du auf der Warteliste stehst, findet an einem anderen Datum statt:`,
    "",
    details.lessonName,
    `Neu: ${when}`,
    `Bisher: ${before}`,
    ...(details.message ? ["", details.message] : []),
    "",
    "Du stehst weiterhin auf der Warteliste. Wird ein Platz frei, bekommst du sofort eine Mail.",
    "",
    "Passt dir das neue Datum nicht? Von der Warteliste streichen:",
    removeUrl,
  ].join("\n");

  const html = mailLayout(
    "Der Kurs hat ein neues Datum",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 16px;">Der Kurs, für den du auf der Warteliste stehst, findet an einem anderen Datum statt.</p>
<p style="margin:0 0 6px;font-weight:700;">${escapeHtml(details.lessonName)}</p>
<p style="margin:0 0 20px;">Neu: <strong>${escapeHtml(when)}</strong><br><span style="color:#515052;font-size:14px;">Bisher: <span style="text-decoration:line-through;">${escapeHtml(before)}</span></span></p>
${details.message ? `<p style="margin:0 0 20px;white-space:pre-line;">${escapeHtml(details.message)}</p>` : ""}
<p style="margin:0 0 20px;color:#515052;">Du stehst weiterhin auf der Warteliste. Wird ein Platz frei, bekommst du sofort eine Mail.</p>
<p style="margin:0;color:#515052;font-size:14px;">Passt dir das neue Datum nicht? <a href="${escapeHtml(removeUrl)}" style="color:#FF312E;font-weight:700;text-decoration:none;">Von der Warteliste streichen</a></p>`,
  );

  await sendMail({
    to: details.to,
    subject: `Neues Datum: ${details.lessonName} am ${formatDayLong(details.day)}`,
    text,
    html,
  });
}

/**
 * Einmalige Bitte um eine Google-Bewertung — nur an Kundschaft, die bei der
 * Buchung ausdrücklich eingewilligt hat (siehe lib/reviews.ts).
 */
export async function sendReviewRequest(details: {
  to: string;
  name: string;
  lessonName: string;
  reviewUrl: string;
}): Promise<void> {
  const text = [
    `Hallo ${details.name}`.trim(),
    "",
    `Danke, dass du bei ${site.name} warst (${details.lessonName}).`,
    "",
    "Wenn du zufrieden warst, hilft uns eine kurze Bewertung auf Google sehr. Andere, die eine Fahrschule suchen, sehen so, wie es bei uns ist. Das dauert etwa eine Minute:",
    details.reviewUrl,
    "",
    "Du bekommst diese Bitte nur einmal, weil du bei der Buchung zugestimmt hast. Es folgt keine weitere Mail dieser Art.",
    "",
    `Dein Team von ${site.name}`,
  ].join("\n");

  const html = mailLayout(
    "Wie war es bei uns?",
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(details.name)}</p>
<p style="margin:0 0 16px;">Danke, dass du bei ${escapeHtml(site.name)} warst (${escapeHtml(details.lessonName)}).</p>
<p style="margin:0 0 20px;">Wenn du zufrieden warst, hilft uns eine kurze Bewertung auf Google sehr. Andere, die eine Fahrschule suchen, sehen so, wie es bei uns ist. Das dauert etwa eine Minute.</p>
<p style="margin:0 0 24px;">
  <a href="${escapeHtml(details.reviewUrl)}" style="display:inline-block;background:#FF312E;color:#000103;text-decoration:none;font-weight:700;padding:13px 22px;">Auf Google bewerten</a>
</p>
<p style="margin:0 0 16px;color:#515052;font-size:14px;">Du bekommst diese Bitte nur einmal, weil du bei der Buchung zugestimmt hast. Es folgt keine weitere Mail dieser Art.</p>
<p style="margin:0;">Dein Team von ${escapeHtml(site.name)}</p>`,
  );

  await sendMail({ to: details.to, subject: `Wie war es bei ${site.name}?`, text, html });
}

/** Eine Änderung im Kalender einer Fahrlehrperson. */
export type StaffNotice = {
  kind: "neu" | "abgesagt" | "verschoben" | "uebernommen" | "abgegeben";
  lessonName: string;
  /** Voller Name; in die Mail kommt nur der Vorname. Null bei einem ganzen Kurs. */
  customerName: string | null;
  /** Bei einem ganzen Kurs: wie viele angemeldet sind. */
  participants?: number;
  /** Beginn, bei "verschoben" der neue. Mehrere bei einer Serie. */
  startsAt: Date[];
  previousStartsAt?: Date;
} & CourseParts;

const NOTICE_HEADING: Record<StaffNotice["kind"], string> = {
  neu: "Neuer Termin",
  abgesagt: "Termin abgesagt",
  verschoben: "Termin verschoben",
  uebernommen: "Du übernimmst einen Termin",
  abgegeben: "Ein Termin ist bei jemand anderem",
};

/**
 * Kurze Meldung an die Fahrlehrperson. Nur Vorname und Zeit: diese Mails
 * landen oft in einem privaten Postfach und bleiben dort liegen, lange
 * nachdem die Angaben in der Buchung gelöscht sind. Den Rest zeigt der
 * Kalender hinter der Anmeldung.
 */
export async function sendStaffNotice(to: string, notice: StaffNotice): Promise<void> {
  const heading = NOTICE_HEADING[notice.kind];
  const first = notice.customerName?.trim().split(/\s+/)[0];
  const who = first
    ? `${notice.lessonName} mit ${first}`
    : notice.participants
      ? `${notice.lessonName}, ${notice.participants} ${notice.participants === 1 ? "Anmeldung" : "Anmeldungen"}`
      : notice.lessonName;
  const at = (date: Date) => `${formatDayLong(zurichDay(date))}, ${zurichTime(date)} Uhr`;
  const when = notice.startsAt.length === 1 ? whenLines(notice.startsAt[0], notice) : notice.startsAt.map(at);
  const url = `${env.appUrl}/team/kalender?ansicht=woche&woche=${zurichDay(notice.startsAt[0])}`;

  const text = [
    who,
    ...when,
    ...(notice.previousStartsAt ? [`Bisher: ${at(notice.previousStartsAt)}`] : []),
    "",
    "Alle Angaben stehen im Kalender:",
    url,
    "",
    "Diese Mails kannst du unter «Mein Konto» abschalten.",
  ].join("\n");

  const html = mailLayout(
    heading,
    `<p style="margin:0 0 6px;font-weight:700;">${escapeHtml(who)}</p>
<p style="margin:0 0 20px;">${when.map(escapeHtml).join("<br>")}${
      notice.previousStartsAt
        ? `<br><span style="color:#515052;font-size:14px;">Bisher: ${escapeHtml(at(notice.previousStartsAt))}</span>`
        : ""
    }</p>
<p style="margin:0 0 20px;"><a href="${escapeHtml(url)}" style="display:inline-block;background:#FF312E;color:#000103;text-decoration:none;font-weight:700;padding:13px 22px;">Im Kalender ansehen</a></p>
<p style="margin:0;color:#515052;font-size:14px;">Diese Mails kannst du unter «Mein Konto» abschalten.</p>`,
  );

  const start = notice.startsAt[0];
  await sendMail({
    to,
    subject: `${heading}: ${formatDayShort(zurichDay(start))}, ${zurichTime(start)} Uhr`,
    text,
    html,
  });
}
