import { z } from "zod";
import { parsePhone, splitPhone } from "./phone";
import { isCalendarDay, isClockTime } from "./time";

/**
 * Gemeinsame Eingabeprüfung der öffentlichen Formulare und Adressen
 * (Buchen, Warteliste, Kontakt, Links aus Mails).
 */

// Steuerzeichen nimmt Postgres teils gar nicht an (ein Nullzeichen bricht die
// Abfrage ab, die Seite endete mit einem Serverfehler), und die Zeichen für
// die Schreibrichtung können Text in Mails verdrehen. Im Freitext sind
// Zeilenumbruch und Tabulator erlaubt.
const CONTROL = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const CONTROL_EXCEPT_LINES = /[^\P{Cc}\r\n\t]|[\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

const BAD_CHARACTERS = "Hier stehen Zeichen drin, die wir nicht verarbeiten können.";

/**
 * Sieht der Name nach einem Link, einer Mailadresse oder einer
 * Telefonnummer aus? Der Name steht als Anrede in Mails, die an eine frei
 * wählbare Adresse gehen — mit einem Link darin liesse sich über unsere
 * Domain fremde Werbung verschicken. "Dr.med." und "J.P. Meier" gehen durch.
 */
function looksLikeLink(value: string): boolean {
  return (
    /[@<>]|:\/\/|www\./i.test(value) ||
    /(?<![\p{L}\d])(?!(?:dr|prof|st)\.)[\p{L}\d-]{2,}\.\p{L}{2,}/iu.test(value) ||
    /(?:\d\D*){5}/.test(value)
  );
}

export const personName = z
  .string()
  .trim()
  .min(2, "Bitte gib deinen Namen an.")
  .max(120, "Der Name ist zu lang.")
  .refine((value) => !CONTROL.test(value), BAD_CHARACTERS)
  .refine((value) => !looksLikeLink(value), "Bitte nur deinen Namen, ohne Link oder Nummer.");

export const mailAddress = z
  .string()
  .trim()
  .toLowerCase()
  .max(180, "Die Adresse ist zu lang.")
  .email("Diese Mailadresse stimmt nicht.");

/** Erwartet den Rohwert aus rawPhoneFrom, liefert die einheitliche Schreibweise. */
export const phoneNumber = z.string().transform((raw, context) => {
  const phone = parsePhone(raw);
  if (phone) return phone;
  context.addIssue({
    code: z.ZodIssueCode.custom,
    message: splitPhone(raw).number
      ? "Diese Telefonnummer stimmt nicht. So sieht sie aus: 079 123 45 67."
      : "Bitte gib eine Telefonnummer an.",
  });
  return z.NEVER;
});

export const withoutControls = (value: string) => !CONTROL_EXCEPT_LINES.test(value);
export { BAD_CHARACTERS };

/** Ein Formularfeld als Text; fehlt es oder ist es eine Datei, leer. */
export function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

/** Kürzel eines Angebots aus der Adresse; null, wenn es keines sein kann. */
export function slugParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first && /^[\w-]{1,60}$/.test(first) ? first : null;
}

/** Schlüssel aus einem Link in unseren Mails (newCancelToken und Verwandte). */
export function isLinkToken(value: string): boolean {
  return /^[\w-]{20,100}$/.test(value);
}

/**
 * Für Werte aus der Adresse, die auch fehlen oder mehrfach dastehen können.
 * "2026-02-31" hat die richtige Form, liess die Seite aber abstürzen.
 */
export function isDayParam(value: unknown): value is string {
  return typeof value === "string" && isCalendarDay(value);
}

export function isTimeParam(value: unknown): value is string {
  return typeof value === "string" && isClockTime(value);
}
