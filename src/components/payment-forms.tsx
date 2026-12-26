"use client";

import { useActionState } from "react";
import {
  changePriceAction,
  markPaidAction,
  settleOldAction,
  toggleWaivedAction,
  undoPaidAction,
  type PaymentState,
} from "@/app/team/zahlungen/actions";
import { PAYMENT_METHODS } from "@/lib/payment-methods";

function Message({ state }: { state: PaymentState }) {
  if (state.error) {
    return (
      <p role="alert" className="text-fine font-semibold text-danger mt-2">
        {state.error}
      </p>
    );
  }
  if (!state.ok) return null;
  return (
    <p role="status" className="text-fine font-semibold text-success mt-2">
      {state.ok}
    </p>
  );
}

/**
 * Ein Knopf je Zahlungsart: einmal tippen genügt. Je ein eigenes Formular mit
 * verstecktem Feld, nicht ein Formular mit fünf Knöpfen: wer tippt, bevor die
 * Seite fertig geladen ist, dessen Knopf ging in den Formulardaten verloren.
 */
export function PaidButtons({ id, label }: { id: string; label: string }) {
  const [state, action, pending] = useActionState(markPaidAction, {});
  return (
    <div>
      <div role="group" aria-label={`Bezahlt: ${label}`} className="flex flex-wrap gap-1.5">
        {PAYMENT_METHODS.map((method) => (
          <form key={method.value} action={action}>
            <input type="hidden" name="id" value={id} />
            <input type="hidden" name="art" value={method.value} />
            <button type="submit" disabled={pending} className="btn btn-outline py-2 px-3 text-fine">
              {method.label}
            </button>
          </form>
        ))}
      </div>
      <Message state={state} />
    </div>
  );
}

export function UndoPaidButton({ id }: { id: string }) {
  const [state, action, pending] = useActionState(undoPaidAction, {});
  return (
    <form action={action}>
      <input type="hidden" name="id" value={id} />
      <button type="submit" disabled={pending} className="text-fine font-semibold underline underline-offset-4">
        Doch nicht bezahlt
      </button>
      <Message state={state} />
    </form>
  );
}

export function WaiveButton({ id, waived }: { id: string; waived: boolean }) {
  const [state, action, pending] = useActionState(toggleWaivedAction, {});
  return (
    <form action={action}>
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="erlassen" value={waived ? "nein" : "ja"} />
      <button type="submit" disabled={pending} className="text-fine font-semibold underline underline-offset-4">
        {waived ? "Doch verlangen" : "Betrag erlassen"}
      </button>
      <Message state={state} />
    </form>
  );
}

export function PriceForm({ id, price }: { id: string; price: string }) {
  const [state, action, pending] = useActionState(changePriceAction, {});
  return (
    <form action={action}>
      <input type="hidden" name="id" value={id} />
      <label className="field-label" htmlFor="preis">
        Preis in Franken
      </label>
      <div className="flex flex-wrap gap-3">
        <input
          id="preis"
          name="preis"
          inputMode="decimal"
          required
          maxLength={9}
          className="field nums max-w-[9rem]"
          key={price}
          defaultValue={price}
        />
        <button type="submit" disabled={pending} className="btn btn-outline">
          {pending ? "Speichert …" : "Preis ändern"}
        </button>
      </div>
      <Message state={state} />
    </form>
  );
}

export function SettleOldForm({ today }: { today: string }) {
  const [state, action, pending] = useActionState(settleOldAction, {});
  return (
    <form
      action={action}
      onSubmit={(event) => {
        if (!window.confirm("Alle offenen Termine vor diesem Datum als bezahlt markieren?")) event.preventDefault();
      }}
    >
      <label className="field-label" htmlFor="vor">
        Alles vor diesem Datum
      </label>
      <div className="flex flex-wrap gap-3">
        <input id="vor" name="vor" type="date" required max={today} defaultValue={today} className="field max-w-[12rem]" />
        <button type="submit" disabled={pending} className="btn btn-outline">
          Als bezahlt markieren
        </button>
      </div>
      <Message state={state} />
    </form>
  );
}
