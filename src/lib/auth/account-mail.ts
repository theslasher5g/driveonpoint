import "server-only";
import { after } from "next/server";
import { env } from "../env";
import { escapeHtml, mailLayout, sendMail } from "../mail";
import { site } from "../site";
import { formatDayLong, zurichDay, zurichTime } from "../time";

/**
 * Meldet der Person jede Änderung an den Schlüsseln zu ihrem Konto. Wer eine
 * offene Sitzung oder ein Passwort missbraucht, soll das nicht still tun
 * können — die Mail ist oft der einzige Hinweis.
 */
const CHANGES = {
  "passwort-geaendert": {
    subject: "Dein Passwort wurde geändert",
    what: "Das Passwort deines Kontos wurde geändert. Alle anderen Geräte sind abgemeldet.",
  },
  "passwort-per-link": {
    subject: "Dein Passwort wurde neu gesetzt",
    what: "Das Passwort deines Kontos wurde über den Link aus der Mail neu gesetzt. Alle Geräte sind abgemeldet, und dein Kalender-Link wurde erneuert: Hast du den Kalender abonniert, richte ihn unter „Mein Konto“ neu ein.",
  },
  "passwort-durch-administration": {
    subject: "Dein Passwort wurde zurückgesetzt",
    what: "Die Administration hat dein Passwort zurückgesetzt und gibt dir ein Startpasswort weiter. Alle Geräte sind abgemeldet, und dein Kalender-Link wurde erneuert.",
  },
  "mfa-eingerichtet": {
    subject: "Zwei-Faktor-Authentifizierung eingerichtet",
    what: "Für dein Konto wurde die Zwei-Faktor-Authentifizierung eingerichtet. Bei der Anmeldung braucht es ab jetzt zusätzlich einen Code aus der App.",
  },
  "mfa-deaktiviert": {
    subject: "Zwei-Faktor-Authentifizierung ausgeschaltet",
    what: "Die Zwei-Faktor-Authentifizierung deines Kontos wurde ausgeschaltet. Für die Anmeldung genügt jetzt das Passwort.",
  },
  "mfa-durch-administration": {
    subject: "Zwei-Faktor-Authentifizierung zurückgesetzt",
    what: "Die Administration hat die Zwei-Faktor-Authentifizierung deines Kontos zurückgesetzt. Alle Geräte sind abgemeldet, und dein Kalender-Link wurde erneuert. Richte beides unter „Mein Konto“ neu ein.",
  },
} as const;

export type AccountChange = keyof typeof CHANGES;

/**
 * Verschickt wird erst nach der Antwort: ein langsamer oder gestörter
 * Mailserver darf die Änderung weder aufhalten noch scheitern lassen.
 */
export function notifyAccountChange(
  account: { name: string; email: string },
  change: AccountChange,
): void {
  const { subject, what } = CHANGES[change];
  const now = new Date();
  after(async () => {
    try {
      await send(account, subject, what, now);
    } catch (error) {
      console.error("Mail zur Kontoänderung konnte nicht verschickt werden:", error);
    }
  });
}

async function send(
  account: { name: string; email: string },
  subject: string,
  what: string,
  at: Date,
): Promise<void> {
  const firstName = account.name.split(" ")[0];
  const when = `${formatDayLong(zurichDay(at))}, ${zurichTime(at)} Uhr`;
  const resetUrl = `${env.appUrl}/team/passwort-vergessen`;
  const text = [
    `Hallo ${firstName}`,
    "",
    what,
    `Zeitpunkt: ${when}`,
    "",
    "Warst du das nicht oder weisst du nichts davon? Dann setze sofort ein neues Passwort und melde dich bei der Administration:",
    resetUrl,
  ].join("\n");
  const html = mailLayout(
    subject,
    `<p style="margin:0 0 16px;">Hallo ${escapeHtml(firstName)}</p>
<p style="margin:0 0 16px;">${escapeHtml(what)}</p>
<p style="margin:0 0 20px;color:#515052;font-size:14px;">Zeitpunkt: ${escapeHtml(when)}</p>
<p style="margin:0;color:#515052;font-size:14px;">Warst du das nicht oder weisst du nichts davon? Dann <a href="${escapeHtml(resetUrl)}" style="color:#000103;">setze sofort ein neues Passwort</a> und melde dich bei der Administration.</p>`,
  );
  await sendMail({ to: account.email, subject: `${subject} — ${site.name}`, text, html });
}
