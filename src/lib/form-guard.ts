import "server-only";
import { record } from "./audit";
import { wideNetworkKey } from "./ip";
import { blockIp, blockedUntil, consume } from "./rate-limit";
import { hashIp } from "./request";

/**
 * Gemeinsame Bremsen der öffentlichen Formulare.
 *
 * Zwei Stufen: Jeder Versuch zählt in einen grosszügigen Topf, der nur
 * Dauerfeuer abfängt. Der strenge Topf zählt erst, was die Prüfung bestanden
 * hat — vorher sperrten fünf Tippfehler jemanden für eine Stunde aus.
 */
type FormScope = "buchung" | "kontakt" | "warteliste";

const HOUR = 3600;
const DAY = 24 * HOUR;
const ATTEMPTS_PER_HOUR = 40;

/**
 * Buchungen zählen pro Termin: zweimal die grösste Auswahl des Formulars
 * (sechs Lektionen) passt hinein. Das Netz darüber fängt IPv6-Anschlüsse
 * auf, die ein ganzes /48 und damit 65'536 einzelne Zähler hätten.
 */
const LIMITS: Record<FormScope, { line: number; network: number }> = {
  buchung: { line: 12, network: 36 },
  kontakt: { line: 5, network: 15 },
  warteliste: { line: 5, network: 15 },
};

const TRAPPED: Record<FormScope, string> = {
  buchung: "Formularfalle bei Buchung ausgelöst",
  kontakt: "Formularfalle im Kontaktformular ausgelöst",
  warteliste: "Formularfalle bei der Warteliste ausgelöst",
};

/** Vor allem anderen: Sperre, Formularfalle, Dauerfeuer. Liefert die Fehlermeldung oder null. */
export async function admitAttempt(
  scope: FormScope,
  ip: string,
  formData: FormData,
): Promise<string | null> {
  if (await blockedUntil(ip)) {
    return "Von dieser Verbindung kamen zu viele Anfragen. Bitte später erneut.";
  }

  // Unsichtbares Feld. Menschen füllen es nicht aus, einfache Skripte schon.
  if ((formData.get("website") as string | null)?.length) {
    await blockIp(ip, 60, TRAPPED[scope]);
    return "Die Anfrage konnte nicht verarbeitet werden.";
  }

  const verdict = await consume(`${scope}-versuch:${ip}`, ATTEMPTS_PER_HOUR, HOUR);
  if (!verdict.ok) {
    await reportLimited(scope, ip);
    return "Zu viele Versuche von dieser Verbindung. Bitte versuche es in einer Stunde.";
  }
  return null;
}

/** Beansprucht `amount` Plätze im strengen Topf, bevor irgendetwas angelegt oder verschickt wird. */
export async function claimQuota(scope: FormScope, ip: string, amount = 1): Promise<boolean> {
  const { line, network } = LIMITS[scope];
  const wide = wideNetworkKey(ip);
  const ok =
    (await consume(`${scope}:${ip}`, line, HOUR, amount)).ok &&
    (wide === ip || (await consume(`${scope}-netz:${wide}`, network, HOUR, amount)).ok);
  if (!ok) await reportLimited(scope, ip);
  return ok;
}

/**
 * Ein Protokolleintrag pro Anschluss und Stunde genügt: sonst schriebe jede
 * abgewiesene Anfrage eine Zeile, und das Protokoll liesse sich damit fluten.
 */
export async function reportLimited(
  scope: FormScope,
  ip: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  const first = await consume(`${scope}-gemeldet:${wideNetworkKey(ip)}`, 1, HOUR);
  if (first.ok) {
    await record(`${scope}.begrenzt`, { label: "System" }, { ...detail, adresse: hashIp(ip) });
  }
}

/**
 * Wie viele automatische Mails eine einzelne Adresse über die Formulare
 * bekommen kann, egal von wie vielen Anschlüssen aus. Die Adresse ist frei
 * wählbar — ohne Obergrenze liesse sich ein fremdes Postfach zuschütten.
 * Kontakt und Warteliste teilen sich einen Topf; Buchungen haben einen
 * eigenen, damit Kontaktanfragen auf einen fremden Namen dessen Buchung
 * nicht blockieren.
 */
const MAIL_LIMITS = {
  bestaetigung: { hour: 3, day: 6 },
  buchung: { hour: 6, day: 12 },
};

export async function claimMailTo(
  email: string,
  purpose: keyof typeof MAIL_LIMITS,
): Promise<boolean> {
  const { hour, day } = MAIL_LIMITS[purpose];
  const mailbox = mailboxOf(email);
  return (
    (await consume(`mail-${purpose}-stunde:${mailbox}`, hour, HOUR)).ok &&
    (await consume(`mail-${purpose}-tag:${mailbox}`, day, DAY)).ok
  );
}

/** "a+1@…" und "a+2@…" sind dasselbe Postfach, bei Gmail auch mit Punkten. */
function mailboxOf(email: string): string {
  const at = email.lastIndexOf("@");
  const domain = email.slice(at + 1);
  const local = email.slice(0, at).split("+")[0];
  return domain === "gmail.com" || domain === "googlemail.com"
    ? `${local.replaceAll(".", "")}@gmail.com`
    : `${local}@${domain}`;
}
