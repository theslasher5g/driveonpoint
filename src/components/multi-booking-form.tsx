"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { createMultiBookingAction, type BookingState } from "@/app/buchen/actions";
import { CaptchaField } from "./captcha-field";
import { FormError, TermsField, TextAreaField, TextField } from "./form-field";
import { Honeypot } from "./honeypot";
import { PhoneField } from "./phone-field";
import { ReviewConsent } from "./review-consent";

const EMPTY: BookingState = {};

export function MultiBookingForm({ slug, termine }: { slug: string; termine: string[] }) {
  const [state, action] = useActionState(createMultiBookingAction, EMPTY);

  return (
    <form action={action} noValidate className="space-y-5">
      <input type="hidden" name="angebot" value={slug} />
      {termine.map((termin) => (
        <input key={termin} type="hidden" name="termin" value={termin} />
      ))}
      <Honeypot />

      <FormError state={state} />

      <TextField
        name="name"
        label="Vor- und Nachname"
        autoComplete="name"
        error={state.fieldErrors?.name}
        defaultValue={state.values?.name}
        required
      />
      <TextField
        name="email"
        type="email"
        label="Mailadresse"
        hint="Hierhin geht ein Link, mit dem du die Buchung bestätigst."
        autoComplete="email"
        inputMode="email"
        error={state.fieldErrors?.email}
        defaultValue={state.values?.email}
        required
      />
      {/* Mehrfachbuchungen gibt es nur für Fahrstunden — immer Abholung. */}
      <PhoneField error={state.fieldErrors?.telefon} defaultValue={state.values?.telefon} />
      <p className="notice notice-quiet">
        Deine Fahrlehrperson meldet sich vor der Lektion telefonisch, um den Treffpunkt zu
        vereinbaren.
      </p>

      <TextAreaField
        name="bemerkung"
        label="Bemerkung"
        optional
        rows={3}
        maxLength={500}
        placeholder="Zum Beispiel ein abweichender Treffpunkt."
        error={state.fieldErrors?.bemerkung}
        defaultValue={state.values?.bemerkung}
      />

      <CaptchaField scope="buchung" refreshOn={state} />

      <TermsField error={state.fieldErrors?.agb} checked={state.values?.agb === "ja"} />

      <ReviewConsent checked={state.values?.bewertung === "ja"} />

      <SubmitButton count={termine.length} />
    </form>
  );
}

function SubmitButton({ count }: { count: number }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="btn btn-primary w-full sm:w-auto" disabled={pending}>
      {pending
        ? "Wird eingetragen …"
        : count === 1
          ? "Termin verbindlich buchen"
          : `${count} Termine verbindlich buchen`}
    </button>
  );
}
