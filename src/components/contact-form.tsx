"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { sendContactAction, type ContactState } from "@/app/kontakt/actions";
import { CaptchaField } from "./captcha-field";
import { FormError, TextAreaField, TextField } from "./form-field";
import { Honeypot } from "./honeypot";
import { PhoneField } from "./phone-field";

const EMPTY: ContactState = {};

export function ContactForm() {
  const [state, action] = useActionState(sendContactAction, EMPTY);

  if (state.ok) {
    return (
      <div className="notice notice-success max-w-xl" role="status">
        <h2 className="text-lg font-bold">Nachricht ist angekommen</h2>
        <p className="text-slate mt-2">
          Wir melden uns innert zwei Werktagen. Eine Bestätigung geht an deine Mailadresse.
        </p>
      </div>
    );
  }

  return (
    <form action={action} noValidate className="space-y-5 max-w-xl">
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
        autoComplete="email"
        inputMode="email"
        error={state.fieldErrors?.email}
        defaultValue={state.values?.email}
        required
      />
      <PhoneField error={state.fieldErrors?.telefon} defaultValue={state.values?.telefon} />

      <TextAreaField
        name="nachricht"
        label="Deine Nachricht"
        rows={6}
        maxLength={2000}
        error={state.fieldErrors?.nachricht}
        defaultValue={state.values?.nachricht}
      />

      <CaptchaField scope="kontakt" refreshOn={state} />

      <p className="text-fine text-slate">
        Deine Angaben werden ausschliesslich zur Beantwortung dieser Anfrage verwendet und
        spätestens nach 30 Tagen gelöscht.
      </p>

      <SubmitButton />
    </form>
  );
}

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="btn btn-primary w-full sm:w-auto" disabled={pending}>
      {pending ? "Wird gesendet …" : "Nachricht senden"}
    </button>
  );
}
