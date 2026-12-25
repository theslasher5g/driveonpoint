"use client";

import { useActionState, useEffect, useState } from "react";
import { useFormStatus } from "react-dom";
import { createPromotionAction, type PromotionState } from "@/app/team/aktionen/actions";

type Kind = "prozent" | "betrag";

const EMPTY: PromotionState = {};

export function PromotionForm({
  offers,
  today,
}: {
  offers: { id: string; name: string }[];
  today: string;
}) {
  const [state, action] = useActionState(createPromotionAction, EMPTY);
  // React leert das Formular nach jedem Absenden auf die Vorgabewerte. Nach
  // einem Fehler sind das die eingegebenen Werte, damit niemand alles neu
  // tippen muss.
  const typed = state.values;
  const initialKind: Kind = typed?.art === "betrag" ? "betrag" : "prozent";
  const initialOffer = typed?.angebot || "alle";
  const [kind, setKind] = useState<Kind>(initialKind);

  // Auch die Beschriftung muss mitziehen: stünde dort „Franken“, während das
  // Feld auf Prozent zurückfällt, würden aus 20 Franken 20 Prozent.
  useEffect(() => setKind(state.values?.art === "betrag" ? "betrag" : "prozent"), [state]);

  return (
    <form action={action} className="space-y-4">
      {state.error && (
        <p role="alert" className="notice notice-error">
          {state.error}
        </p>
      )}
      {state.ok && (
        <p role="status" className="notice notice-success">
          {state.ok}
        </p>
      )}

      <div>
        <label className="field-label" htmlFor="label">
          Wie heisst die Aktion?
        </label>
        <input
          id="label"
          name="label"
          className="field"
          maxLength={80}
          defaultValue={typed?.label}
          placeholder="Sommeraktion — 10 Prozent auf Fahrstunden"
          required
        />
        <p className="field-hint">Dieser Text steht später auf der Website.</p>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div>
          <label className="field-label" htmlFor="art">
            Art des Rabatts
          </label>
          {/* key: ein Auswahlfeld übernimmt einen neuen Vorgabewert nur beim
              Einsetzen. Dasselbe gilt für das Angebot weiter unten. */}
          <select
            key={initialKind}
            id="art"
            name="art"
            className="field"
            defaultValue={initialKind}
            onChange={(event) => setKind(event.target.value as Kind)}
          >
            <option value="prozent">Prozent</option>
            <option value="betrag">Fester Betrag</option>
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="wert">
            {kind === "prozent" ? "Prozent" : "Franken"}
          </label>
          <input
            id="wert"
            name="wert"
            type="number"
            inputMode="decimal"
            step={kind === "prozent" ? "1" : "0.05"}
            min="0"
            max={kind === "prozent" ? "100" : undefined}
            className="field nums"
            defaultValue={typed?.wert}
            required
          />
        </div>
      </div>

      <div>
        <label className="field-label" htmlFor="angebot">
          Gilt für
        </label>
        <select key={initialOffer} id="angebot" name="angebot" className="field" defaultValue={initialOffer}>
          <option value="alle">Alle Angebote</option>
          {offers.map((offer) => (
            <option key={offer.id} value={offer.id}>
              {offer.name}
            </option>
          ))}
        </select>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div>
          <label className="field-label" htmlFor="von">
            Von
          </label>
          <input id="von" name="von" type="date" className="field nums" defaultValue={typed?.von ?? today} required />
        </div>
        <div>
          <label className="field-label" htmlFor="bis">
            Bis und mit
          </label>
          <input id="bis" name="bis" type="date" className="field nums" defaultValue={typed?.bis} required />
        </div>
      </div>

      <SubmitButton />
    </form>
  );
}

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="btn btn-primary" disabled={pending}>
      {pending ? "Wird angelegt …" : "Aktion starten"}
    </button>
  );
}
