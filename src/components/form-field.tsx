"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";

/** Bausteine der öffentlichen Formulare: Buchen, Warteliste, Kontakt. */

/**
 * Meldung über dem Formular. Holt nach einem Fehler den Fokus zum ersten
 * markierten Feld, sonst zu sich selbst: auf dem Handy liegt beides weit
 * über dem Absende-Knopf, und ohne das sah es aus, als passiere nichts.
 *
 * `state` ist die Antwort des Servers — ein neues Objekt bei jedem Versand,
 * damit auch derselbe Fehler zweimal hintereinander wieder hinführt.
 */
export function FormError({ state }: { state: { error?: string } }) {
  const ref = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (!state.error) return;
    const alert = ref.current;
    const target =
      alert?.closest("form")?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? alert;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "start" });
  }, [state]);

  if (!state.error) return null;
  return (
    <p ref={ref} role="alert" tabIndex={-1} className="notice notice-error">
      {state.error}
    </p>
  );
}

export function TextField({
  name,
  label,
  hint,
  error,
  type = "text",
  required,
  autoComplete,
  inputMode,
  defaultValue,
}: {
  name: string;
  label: string;
  hint?: string;
  error?: string;
  type?: string;
  required?: boolean;
  autoComplete?: string;
  inputMode?: "text" | "email" | "tel";
  defaultValue?: string;
}) {
  return (
    <div>
      <label className="field-label" htmlFor={name}>
        {label}
      </label>
      <input
        id={name}
        name={name}
        type={type}
        required={required}
        autoComplete={autoComplete}
        inputMode={inputMode}
        defaultValue={defaultValue}
        className="field"
        aria-invalid={error ? "true" : undefined}
        aria-describedby={hint || error ? `${name}-hinweis` : undefined}
      />
      <Hint name={name} hint={hint} error={error} />
    </div>
  );
}

export function TextAreaField({
  name,
  label,
  optional = false,
  error,
  rows,
  maxLength,
  placeholder,
  defaultValue,
}: {
  name: string;
  label: string;
  optional?: boolean;
  error?: string;
  rows: number;
  maxLength: number;
  placeholder?: string;
  defaultValue?: string;
}) {
  return (
    <div>
      <label className="field-label" htmlFor={name}>
        {label}
        {optional && <span className="font-normal text-slate"> (freiwillig)</span>}
      </label>
      <textarea
        id={name}
        name={name}
        rows={rows}
        maxLength={maxLength}
        required={!optional}
        className="field resize-y"
        aria-invalid={error ? "true" : undefined}
        aria-describedby={error ? `${name}-hinweis` : undefined}
        placeholder={placeholder}
        defaultValue={defaultValue}
      />
      <Hint name={name} error={error} />
    </div>
  );
}

/** Das AGB-Häkchen beider Buchungsformulare. */
export function TermsField({ error, checked }: { error?: string; checked: boolean }) {
  return (
    <div>
      <label className="flex gap-3 items-start cursor-pointer">
        <input
          type="checkbox"
          name="agb"
          value="ja"
          required
          className="mt-1 w-5 h-5 accent-signal shrink-0"
          defaultChecked={checked}
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? "agb-hinweis" : undefined}
        />
        <span className="text-fine">
          Ich habe die{" "}
          <Link href="/agb" className="font-semibold underline underline-offset-4">
            Bedingungen
          </Link>{" "}
          und die{" "}
          <Link href="/datenschutz" className="font-semibold underline underline-offset-4">
            Datenschutzerklärung
          </Link>{" "}
          gelesen. Meine Angaben werden 30 Tage nach dem Termin gelöscht, die Ausbildungskarte zu
          Fahrstunden nach zwei Jahren.
        </span>
      </label>
      <Hint name="agb" error={error} />
    </div>
  );
}

function Hint({ name, hint, error }: { name: string; hint?: string; error?: string }) {
  if (!hint && !error) return null;
  return (
    <p id={`${name}-hinweis`} className={`field-hint ${error ? "text-danger font-semibold" : ""}`}>
      {error ?? hint}
    </p>
  );
}
