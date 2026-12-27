"use client";

import { useEffect, useRef, useState } from "react";
import { COUNTRY_CODES, normalisePhone, splitPhone } from "@/lib/phone";

type Props = {
  name?: string;
  label?: string;
  hint?: string;
  error?: string;
  defaultValue?: string;
  /** Fremde Nummer, die fehlen darf: kein Pflichtfeld, kein Vorschlag mit der eigenen. */
  optional?: boolean;
};

/**
 * Telefonnummer mit Vorwahl-Auswahl statt freiem Text — die Fahrlehrperson
 * ruft über diese Nummer an, um den Treffpunkt zu vereinbaren, deshalb muss
 * sie stimmen. Schweiz ist voreingestellt, andere Vorwahlen lassen sich
 * wählen.
 *
 * Abgeschickt werden die beiden sichtbaren Felder (`telefon-vorwahl`,
 * `telefon-nummer`) und zusätzlich die fertige Nummer unter `name`. Der
 * Server liest sie über rawPhoneFrom/phoneFrom aus lib/phone: das versteckte
 * Feld bleibt leer, solange die Seite noch lädt, und wer dann schon tippte,
 * verlor vorher seine Nummer.
 */
export function PhoneField(props: Props) {
  // Nach einem Fehler kommt der getippte Wert als neue Vorgabe zurück. Neu
  // aufbauen statt nachführen: React setzt das Formular dabei zurück, und die
  // Länderauswahl spränge sonst auf Schweiz.
  return <PhoneInputs key={props.defaultValue ?? ""} {...props} />;
}

function PhoneInputs({ name = "telefon", label = "Telefonnummer", hint, error, defaultValue, optional }: Props) {
  const initial = splitPhone(defaultValue);
  const [code, setCode] = useState(initial.code);
  const [number, setNumber] = useState(initial.number);
  const codeRef = useRef<HTMLSelectElement>(null);
  const numberRef = useRef<HTMLInputElement>(null);

  // Übernimmt, was schon dastand, bevor das Skript geladen war.
  useEffect(() => {
    if (codeRef.current) setCode(codeRef.current.value);
    if (numberRef.current) setNumber(numberRef.current.value);
  }, []);

  const typed = number.trim();
  const combined = typed ? (normalisePhone(code, typed) ?? `${code} ${typed}`) : "";
  const hintId = hint || error ? `${name}-hinweis` : undefined;

  return (
    <div>
      <label className="field-label" htmlFor={`${name}-nummer`}>
        {label}
      </label>
      <div className="flex gap-2">
        <select
          ref={codeRef}
          name={`${name}-vorwahl`}
          aria-label="Vorwahl"
          defaultValue={initial.code}
          onChange={(event) => setCode(event.target.value)}
          className="field w-[9.5rem] shrink-0"
        >
          {COUNTRY_CODES.map((entry) => (
            <option key={entry.code} value={entry.code}>
              {entry.label}
            </option>
          ))}
        </select>
        <input
          ref={numberRef}
          id={`${name}-nummer`}
          name={`${name}-nummer`}
          type="tel"
          inputMode="tel"
          autoComplete={optional ? "off" : "tel-national"}
          required={!optional}
          defaultValue={initial.number}
          onChange={(event) => setNumber(event.target.value)}
          placeholder="79 123 45 67"
          className="field flex-1 min-w-0"
          aria-invalid={error ? "true" : undefined}
          aria-describedby={hintId}
        />
      </div>
      <input type="hidden" name={name} value={combined} />
      {(hint || error) && (
        <p id={hintId} className={`field-hint ${error ? "text-danger font-semibold" : ""}`}>
          {error ?? hint}
        </p>
      )}
    </div>
  );
}
