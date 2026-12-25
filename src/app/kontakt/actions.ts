"use server";

import { z } from "zod";
import { redeemSolution } from "@/lib/captcha";
import { admitAttempt, claimMailTo, claimQuota } from "@/lib/form-guard";
import {
  BAD_CHARACTERS,
  mailAddress,
  personName,
  phoneNumber,
  text,
  withoutControls,
} from "@/lib/form-input";
import { escapeHtml, isRecipientRejected, mailLayout, sendMail } from "@/lib/mail";
import { rawPhoneFrom } from "@/lib/phone";
import { clientIp } from "@/lib/request";
import { site } from "@/lib/site";

export type ContactState = {
  ok?: boolean;
  error?: string;
  fieldErrors?: Record<string, string>;
  /** Das Eingetippte — React leert das Formular nach dem Absenden sonst. */
  values?: Record<string, string>;
};

export async function sendContactAction(
  previous: ContactState,
  formData: FormData,
): Promise<ContactState> {
  let result: ContactState;
  try {
    result = await sendContact(previous, formData);
  } catch (error) {
    // Etwa die Datenbank kurz weg: das Formular soll mit der getippten
    // Nachricht stehen bleiben, nicht einer Fehlerseite weichen.
    console.error("Kontaktanfrage ist fehlgeschlagen:", error);
    result = {
      error: `Das hat gerade nicht geklappt, der Fehler liegt bei uns. Versuch es in ein paar Minuten noch einmal oder ruf uns an: ${site.contact.phone}`,
    };
  }
  if (result.ok) return result;

  return {
    ...result,
    values: {
      name: text(formData, "name").slice(0, 600),
      email: text(formData, "email").slice(0, 600),
      telefon: rawPhoneFrom(formData),
      nachricht: text(formData, "nachricht").slice(0, 2100),
    },
  };
}

const schema = z.object({
  name: personName,
  email: mailAddress,
  telefon: phoneNumber,
  nachricht: z
    .string()
    .trim()
    .min(10, "Schreib bitte ein paar Worte mehr.")
    .max(2000, "Die Nachricht ist zu lang.")
    .refine(withoutControls, BAD_CHARACTERS),
});

async function sendContact(
  _previous: ContactState,
  formData: FormData,
): Promise<ContactState> {
  const ip = await clientIp();
  const refused = await admitAttempt("kontakt", ip, formData);
  if (refused) return { error: refused };

  const parsed = schema.safeParse({
    name: text(formData, "name"),
    email: text(formData, "email"),
    telefon: rawPhoneFrom(formData),
    nachricht: text(formData, "nachricht"),
  });

  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0]);
      fieldErrors[key] ??= issue.message;
    }
    return { error: "Bitte prüfe die markierten Felder.", fieldErrors };
  }

  // Erst nach der Feldprüfung: ein Tippfehler soll die Lösung nicht verbrauchen.
  if (!(await redeemSolution("kontakt", formData.get("captcha") as string | null))) {
    return {
      error:
        "Die Sicherheitsprüfung ist nicht durchgelaufen. Warte einen Moment und sende noch einmal.",
    };
  }

  const input = parsed.data;

  if (!(await claimQuota("kontakt", ip))) {
    return {
      error: `Zu viele Nachrichten von dieser Verbindung. Bitte versuche es später oder ruf uns an: ${site.contact.phone}`,
    };
  }

  try {
    await sendMail({
      to: site.contact.email,
      subject: `Anfrage über die Website — ${input.name}`,
      text: [
        `Name: ${input.name}`,
        `Mail: ${input.email}`,
        `Telefon: ${input.telefon}`,
        "",
        input.nachricht,
      ].join("\n"),
      html: mailLayout(
        "Anfrage über die Website",
        `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:0 0 20px;">
  <tr><td style="padding:8px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;width:32%;">Name</td>
      <td style="padding:8px 0;border-bottom:1px solid #D6D6D2;font-weight:700;">${escapeHtml(input.name)}</td></tr>
  <tr><td style="padding:8px 0;border-bottom:1px solid #D6D6D2;font-size:14px;color:#515052;">Mail</td>
      <td style="padding:8px 0;border-bottom:1px solid #D6D6D2;">${escapeHtml(input.email)}</td></tr>
  <tr><td style="padding:8px 0;font-size:14px;color:#515052;">Telefon</td>
      <td style="padding:8px 0;">${escapeHtml(input.telefon)}</td></tr>
</table>
<p style="margin:0;white-space:pre-wrap;">${escapeHtml(input.nachricht)}</p>`,
      ),
    });
  } catch (error) {
    console.error("Kontaktanfrage konnte nicht versendet werden:", error);
    return {
      error: `Die Nachricht konnte nicht zugestellt werden. Ruf uns bitte an: ${site.contact.phone}`,
    };
  }

  // Eingangsbestätigung an die absendende Person — nur, wenn der Versand
  // an uns geklappt hat. Ohne den Text der Nachricht: die Adresse ist frei
  // wählbar, sonst liesse sich über unsere Domain beliebiger Inhalt an Fremde
  // verschicken. Ist das Kontingent dieser Adresse aufgebraucht, geht keine
  // weitere raus; bei uns angekommen ist die Anfrage trotzdem.
  if (!(await claimMailTo(input.email, "bestaetigung"))) return { ok: true };
  try {
    await sendMail({
      to: input.email,
      subject: "Deine Anfrage ist angekommen",
      text: [
        `Hallo ${input.name}`,
        "",
        "Wir haben deine Nachricht erhalten und melden uns innert zwei Werktagen.",
        "",
        "Hast du uns nicht geschrieben? Dann ignoriere diese Mail.",
        "",
        `${site.legalName}, ${site.contact.phone}`,
      ].join("\n"),
      html: mailLayout(
        "Deine Anfrage ist angekommen",
        `<p style="margin:0 0 16px;">Hallo ${escapeHtml(input.name)}</p>
<p style="margin:0 0 16px;">Wir haben deine Nachricht erhalten und melden uns innert zwei Werktagen.</p>
<p style="margin:0;color:#515052;font-size:14px;">Hast du uns nicht geschrieben? Dann ignoriere diese Mail.</p>`,
      ),
    });
  } catch (error) {
    console.error("Eingangsbestätigung konnte nicht versendet werden:", error);
    // Vertippt: unsere Antwort käme nie an. Lieber gleich nachfragen, auch
    // wenn die Anfrage danach zweimal im Postfach liegt.
    if (isRecipientRejected(error)) {
      return {
        error: "Bitte prüfe die markierten Felder.",
        fieldErrors: {
          email:
            "An diese Adresse lässt sich keine Mail zustellen, unsere Antwort käme nicht an. Hast du dich vertippt?",
        },
      };
    }
  }

  return { ok: true };
}
