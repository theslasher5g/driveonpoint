"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { createBookingAction, type BookingState } from "@/app/buchen/actions";
import { CaptchaField } from "./captcha-field";
import { FormError, TermsField, TextAreaField, TextField } from "./form-field";
import { Honeypot } from "./honeypot";
import { PhoneField } from "./phone-field";
import { ReviewConsent } from "./review-consent";

const EMPTY: BookingState = {};

export function BookingForm({
  slug,
  day,
  time,
  pickup,
}: {
  slug: string;
  day: string;
  time: string;
  /** Abholung statt fester Kursort — die Fahrlehrperson ruft an, um den Treffpunkt zu vereinbaren. */
  pickup: boolean;
}) {
  const [state, action] = useActionState(createBookingAction, EMPTY);

  return (
    <form action={action} noValidate className="space-y-5">
      <input type="hidden" name="angebot" value={slug} />
      <input type="hidden" name="tag" value={day} />
      <input type="hidden" name="zeit" value={time} />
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
      <PhoneField
        hint={pickup ? undefined : "Falls wir kurzfristig etwas verschieben müssen."}
        error={state.fieldErrors?.telefon}
        defaultValue={state.values?.telefon}
      />
      {pickup && (
        <p className="notice notice-quiet">
          Deine Fahrlehrperson meldet sich vor der Lektion telefonisch, um den Treffpunkt zu
          vereinbaren.
        </p>
      )}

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

      <SubmitButton />
    </form>
  );
}

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="btn btn-primary w-full sm:w-auto" disabled={pending}>
      {pending ? "Wird eingetragen …" : "Termin verbindlich buchen"}
    </button>
  );
}
