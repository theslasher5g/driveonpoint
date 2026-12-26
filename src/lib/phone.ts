/**
 * Telefonnummern an einer Stelle prüfen und in eine einheitliche Form
 * bringen — für Server und Browser, deshalb ohne "server-only".
 *
 * Gespeichert wird "+41 79 123 45 67": lesbar für die Fahrlehrperson, und
 * ohne Leerzeichen direkt wählbar. Vorher blieb die führende Null stehen,
 * wenn jemand wie gewohnt "079 …" tippte — "+41 079 …" lässt sich vom Handy
 * aus nicht anrufen.
 */

type Country = {
  code: string;
  label: string;
  /** So viele Ziffern folgen auf die Vorwahl, ohne die führende Null. */
  min: number;
  max: number;
  /** In Italien gehört die führende Null zur Nummer und wird mitgewählt. */
  keepsZero?: boolean;
};

/**
 * Vorwahlen der Nachbarländer plus Liechtenstein — die realistische
 * Herkunft unserer Kundschaft rund um Basel. Schweiz zuerst und als
 * Voreinstellung, der Rest alphabetisch.
 */
export const COUNTRY_CODES: readonly Country[] = [
  { code: "+41", label: "Schweiz +41", min: 9, max: 9 },
  { code: "+49", label: "Deutschland +49", min: 6, max: 12 },
  { code: "+43", label: "Österreich +43", min: 6, max: 13 },
  { code: "+33", label: "Frankreich +33", min: 9, max: 9 },
  { code: "+39", label: "Italien +39", min: 6, max: 12, keepsZero: true },
  { code: "+423", label: "Liechtenstein +423", min: 7, max: 9 },
];

export const DEFAULT_COUNTRY = "+41";

const countryOf = (value: string) => COUNTRY_CODES.find((entry) => value.startsWith(entry.code));

/**
 * Einheitliche Schreibweise, oder null, wenn das keine wählbare Nummer sein
 * kann. `country` ist die gewählte Vorwahl; steht in `number` selbst eine
 * (0041, +49 …), gilt die getippte.
 */
export function normalisePhone(country: string, number: string): string | null {
  // Nur, was in einer Telefonnummer vorkommt. Tab, geschütztes und schmales
  // Leerzeichen kommen beim Einfügen aus Kontakten mit.
  let rest = number.replace(/[\t\u00a0\u2007\u2009\u202f]/g, " ").trim();
  if (!/^[0-9+().\s/'-]+$/.test(rest) || /[\r\n\v\f]/.test(rest)) return null;
  // "+41 (0)79 …": die Null in Klammern gilt nur ohne Vorwahl.
  rest = rest.replace(/\(\s*0\s*\)/g, " 0 ").replace(/[^0-9+]+/g, " ").trim();

  let code = COUNTRY_CODES.some((entry) => entry.code === country) ? country : DEFAULT_COUNTRY;

  // Vorwahl trotz Auswahl mitgetippt, auch doppelt ("+41 +41 79 …").
  for (let round = 0; round < 3; round += 1) {
    rest = rest.replace(/^0\s?0\s?(?=[1-9])/, "+").replace(/^\+\s+/, "+");
    if (!rest.startsWith("+")) break;
    const known = countryOf(rest);
    if (!known) return foreign(rest);
    code = known.code;
    rest = rest.slice(code.length).trim();
  }
  if (rest.includes("+")) return null;

  const rule = COUNTRY_CODES.find((entry) => entry.code === code)!;
  if (!rule.keepsZero) rest = rest.replace(/^[0\s]+/, "");

  let digits = rest.replace(/\D/g, "");
  // "41 79 123 45 67" ohne Plus: eindeutig, weil Schweizer Nummern genau
  // neun Ziffern haben.
  if (code === "+41" && digits.length === 11 && digits.startsWith("41")) digits = digits.slice(2);
  if (digits.length < rule.min || digits.length > rule.max) return null;

  if (code === "+41") {
    return `+41 ${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 7)} ${digits.slice(7)}`;
  }
  // Die übrigen Länder gruppieren uneinheitlich: so lassen, wie getippt.
  return `${code} ${rest.replace(/\s+/g, " ").trim()}`;
}

/** Vorwahl ausserhalb der Liste: nur die weltweit gültige Länge prüfen. */
function foreign(value: string): string | null {
  if (value.indexOf("+", 1) > 0) return null;
  const digits = value.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15 || digits.startsWith("0")) return null;
  return value.replace(/\s+/g, " ");
}

/**
 * Ziel für einen Anruf-Link, samt "tel:". Verträgt auch früher gespeicherte
 * Nummern wie "+41 079 …" oder eine ohne Vorwahl.
 */
export function telHref(phone: string): string {
  const number = normalisePhone(DEFAULT_COUNTRY, phone) ?? phone;
  return `tel:${number.replace(/[^0-9+]/g, "")}`;
}

/** Gespeicherten oder zurückgegebenen Wert auf Vorwahl und Rest verteilen. */
export function splitPhone(value?: string): { code: string; number: string } {
  const trimmed = value?.trim();
  if (!trimmed) return { code: DEFAULT_COUNTRY, number: "" };
  const match = countryOf(trimmed);
  if (match) return { code: match.code, number: trimmed.slice(match.code.length).trim() };
  return { code: DEFAULT_COUNTRY, number: trimmed };
}

/**
 * Liest die Nummer aus einem abgeschickten Formular mit PhoneField, so wie
 * sie getippt wurde ("+41 079 …"). Die sichtbaren Felder gehen vor: das
 * versteckte Feld füllt erst das Skript, und wer schneller tippt, als die
 * Seite lädt, schickt es leer ab.
 */
export function rawPhoneFrom(formData: FormData, name = "telefon"): string {
  const text = (key: string) => {
    const value = formData.get(key);
    return typeof value === "string" ? value.trim().slice(0, 60) : null;
  };
  const number = text(`${name}-nummer`);
  if (number === null) return text(name) ?? "";
  return `${text(`${name}-vorwahl`) ?? DEFAULT_COUNTRY} ${number}`.trim();
}

/** Eine Nummer samt Vorwahl in einem Stück ("+41 079 …") prüfen und vereinheitlichen. */
export function parsePhone(raw: string): string | null {
  const { code, number } = splitPhone(raw);
  return normalisePhone(code, number);
}

/** Wie rawPhoneFrom, aber geprüft und vereinheitlicht; null bei einer ungültigen Nummer. */
export function phoneFrom(formData: FormData, name = "telefon"): string | null {
  return parsePhone(rawPhoneFrom(formData, name));
}

/**
 * Link, der auf dem eigenen Telefon eine SMS mit fertigem Text öffnet.
 * Verschickt wird sie erst dort, von der eigenen Nummer. Null bei einer
 * Schweizer Festnetznummer: dort kommt keine SMS an.
 *
 * "?&body=" statt "?body=": so lesen iPhone und Android denselben Link.
 */
export function smsHref(phone: string, text: string): string | null {
  const number = (normalisePhone(DEFAULT_COUNTRY, phone) ?? phone).replace(/[^0-9+]/g, "");
  if (number.startsWith("+41") && !number.startsWith("+417")) return null;
  return `sms:${number}?&body=${encodeURIComponent(text)}`;
}
