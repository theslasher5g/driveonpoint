"use client";

import { useActionState, useState } from "react";
import { PhoneField } from "@/components/phone-field";
import {
  addEntryAction,
  createStudentAction,
  deleteEntryAction,
  deleteStudentAction,
  saveNoteAction,
  setLevelAction,
  unlinkBookingAction,
  updateStudentAction,
  type CardState,
} from "./actions";
import { LEVELS, masteredCount, TRAINING_PLAN, type Level, type Progress } from "@/lib/training-plan";

type Person = { id: string; name: string };
type Details = { name: string; phone: string | null; email: string | null; staffId: string | null };

function Message({ state }: { state: CardState }) {
  if (state.error) {
    return (
      <p role="alert" className="notice notice-error">
        {state.error}
      </p>
    );
  }
  if (!state.ok) return null;
  return (
    <p role="status" className="text-fine font-semibold text-success">
      {state.ok}
    </p>
  );
}

/** Anlegen und Ändern in einem: `cardId` fehlt bei einer neuen Karte. */
export function DetailsForm({
  cardId,
  bookingId,
  details,
  team,
}: {
  cardId?: string;
  bookingId?: string;
  details: Details;
  /** Nur für alle, die zuteilen dürfen; sonst leer. */
  team: Person[];
}) {
  const [state, action, pending] = useActionState(cardId ? updateStudentAction : createStudentAction, {});
  const value = {
    name: state.values?.name ?? details.name,
    phone: state.values?.telefon ?? details.phone ?? "",
    email: state.values?.email ?? details.email ?? "",
    person: state.values?.person ?? details.staffId ?? "",
  };
  return (
    <form action={action} className="grid gap-5 max-w-xl">
      {cardId && <input type="hidden" name="karte" value={cardId} />}
      {bookingId && <input type="hidden" name="termin" value={bookingId} />}
      <div>
        <label className="field-label" htmlFor="name">
          Vor- und Nachname
        </label>
        <input
          id="name"
          name="name"
          className="field"
          maxLength={120}
          required
          autoComplete="off"
          key={value.name}
          defaultValue={value.name}
        />
      </div>
      <PhoneField optional defaultValue={value.phone} />
      <div>
        <label className="field-label" htmlFor="email">
          Mailadresse
        </label>
        <input
          id="email"
          name="email"
          type="email"
          className="field"
          maxLength={200}
          autoComplete="off"
          key={value.email}
          defaultValue={value.email}
        />
        <p className="field-hint">Telefonnummer oder Mailadresse genügt. Daran erkennen wir spätere Termine.</p>
      </div>
      {team.length > 0 && (
        <div>
          <label className="field-label" htmlFor="person">
            Zuständig
          </label>
          <select id="person" name="person" className="field" key={value.person} defaultValue={value.person}>
            <option value="">Niemand fest</option>
            {team.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <Message state={state} />
      <button type="submit" className="btn btn-primary justify-self-start" disabled={pending}>
        {pending ? "Speichert …" : cardId ? "Speichern" : "Karte anlegen"}
      </button>
    </form>
  );
}

/** Lernziele zum Antippen. Speichert sofort; nochmals tippen nimmt zurück. */
export function ProgressBoard({ cardId, initial }: { cardId: string; initial: Progress }) {
  const [progress, setProgress] = useState(initial);
  const [error, setError] = useState<string | null>(null);

  async function choose(key: string, level: Level) {
    const before = progress[key];
    const next = before?.level === level ? 0 : level;
    const apply = (entry: Progress[string] | undefined) =>
      setProgress((current) => {
        const copy = { ...current };
        if (entry) copy[key] = entry;
        else delete copy[key];
        return copy;
      });
    setError(null);
    apply(next === 0 ? undefined : { level: next, day: before?.day ?? "" });
    try {
      const result = await setLevelAction(cardId, key, next);
      if (!result.error) return;
      setError(result.error);
    } catch {
      setError("Das liess sich nicht speichern. Bist du online?");
    }
    apply(before);
  }

  return (
    <div className="grid gap-5">
      {error && (
        <p role="alert" className="notice notice-error">
          {error}
        </p>
      )}
      {TRAINING_PLAN.map((stage) => (
        <section key={stage.title} className="surface bg-paper">
          <div className="flex items-baseline justify-between gap-4 px-5 pt-4 pb-3 border-b border-rule">
            <h3 className="font-bold">
              {stage.title}
              <span className="font-normal text-slate text-fine block">{stage.goal}</span>
            </h3>
            <span className="nums text-fine text-slate shrink-0">
              {masteredCount(progress, stage.items)} von {stage.items.length}
            </span>
          </div>
          <ul className="divide-y divide-rule">
            {stage.items.map((item) => (
              <li
                key={item.key}
                className="px-5 py-3 grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-6"
              >
                <span className="leading-snug">{item.label}</span>
                <div role="group" aria-label={item.label} className="grid grid-cols-3 gap-1.5 sm:w-[20.5rem]">
                  {LEVELS.map((level) => {
                    const active = progress[item.key]?.level === level.value;
                    return (
                      <button
                        key={level.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => choose(item.key, level.value)}
                        className={`rounded-[var(--radius-control)] border px-1.5 py-2.5 text-fine font-semibold transition-colors ${
                          active
                            ? level.value === 3
                              ? "bg-success border-success text-paper"
                              : "bg-deep border-deep text-paper"
                            : "border-rule text-slate hover:border-deep hover:text-deep"
                        }`}
                      >
                        {level.label}
                      </button>
                    );
                  })}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function NoteForm({ cardId, note }: { cardId: string; note: string }) {
  const [state, action, pending] = useActionState(saveNoteAction, {});
  const value = state.values?.notiz ?? note;
  return (
    <form action={action}>
      <input type="hidden" name="karte" value={cardId} />
      <label className="field-label" htmlFor="notiz">
        Notiz für die nächste Fahrstunde
      </label>
      <textarea id="notiz" name="notiz" rows={3} maxLength={1000} className="field" key={value} defaultValue={value} />
      <p className="field-hint">Sieht auch die Vertretung. Bitte nichts zur Gesundheit notieren.</p>
      <div className="flex flex-wrap items-center gap-4 mt-3">
        <button type="submit" className="btn btn-outline py-2.5 px-4" disabled={pending}>
          {pending ? "Speichert …" : "Notiz speichern"}
        </button>
        <Message state={state} />
      </div>
    </form>
  );
}

export function LessonForm({
  cardId,
  today,
  team,
  teacherId,
}: {
  cardId: string;
  today: string;
  /** Nur für die Leitung; alle anderen tragen eigene Lektionen ein. */
  team: Person[];
  teacherId: string;
}) {
  const [state, action, pending] = useActionState(addEntryAction, {});
  const values = state.values ?? {};
  return (
    <form action={action} className="grid gap-4 sm:grid-cols-2 max-w-xl mt-4" key={JSON.stringify(state)}>
      <input type="hidden" name="karte" value={cardId} />
      <div>
        <label className="field-label" htmlFor="art">
          Art
        </label>
        <select id="art" name="art" className="field" defaultValue={values.art ?? "praxis"}>
          <option value="praxis">Fahrstunde</option>
          <option value="theorie">Theorie</option>
        </select>
      </div>
      <div>
        <label className="field-label" htmlFor="lektion-tag">
          Datum
        </label>
        <input id="lektion-tag" name="tag" type="date" className="field" max={today} required defaultValue={values.tag} />
      </div>
      <div>
        <label className="field-label" htmlFor="von">
          Beginn
        </label>
        <input id="von" name="von" type="time" className="field" required defaultValue={values.von} />
      </div>
      <div>
        <label className="field-label" htmlFor="bis">
          Ende
        </label>
        <input id="bis" name="bis" type="time" className="field" required defaultValue={values.bis} />
      </div>
      {team.length > 0 && (
        <div>
          <label className="field-label" htmlFor="lehrperson">
            Erteilt von
          </label>
          <select id="lehrperson" name="lehrperson" className="field" defaultValue={values.lehrperson || teacherId}>
            {team.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="sm:col-span-2 grid gap-4 justify-items-start">
        <Message state={state} />
        <button type="submit" className="btn btn-outline py-2.5 px-4" disabled={pending}>
          {pending ? "Speichert …" : "Lektion eintragen"}
        </button>
      </div>
    </form>
  );
}

export function ExamForm({ cardId, today }: { cardId: string; today: string }) {
  const [state, action, pending] = useActionState(addEntryAction, {});
  const values = state.values ?? {};
  return (
    <form action={action} className="grid gap-4 sm:grid-cols-3 max-w-2xl mt-4" key={JSON.stringify(state)}>
      <input type="hidden" name="karte" value={cardId} />
      <div>
        <label className="field-label" htmlFor="pruefung">
          Prüfung
        </label>
        <select id="pruefung" name="art" className="field" defaultValue={values.art ?? "pruefung-praxis"}>
          <option value="pruefung-praxis">Praktisch</option>
          <option value="pruefung-theorie">Theorie</option>
        </select>
      </div>
      <div>
        <label className="field-label" htmlFor="pruefung-tag">
          Datum
        </label>
        <input id="pruefung-tag" name="tag" type="date" className="field" max={today} required defaultValue={values.tag} />
      </div>
      <div>
        <label className="field-label" htmlFor="resultat">
          Resultat
        </label>
        <select id="resultat" name="resultat" className="field" required defaultValue={values.resultat ?? ""}>
          <option value="" disabled>
            Bitte wählen
          </option>
          <option value="bestanden">Bestanden</option>
          <option value="nicht-bestanden">Nicht bestanden</option>
        </select>
      </div>
      <div className="sm:col-span-3 grid gap-4 justify-items-start">
        <Message state={state} />
        <button type="submit" className="btn btn-outline py-2.5 px-4" disabled={pending}>
          {pending ? "Speichert …" : "Prüfung eintragen"}
        </button>
      </div>
    </form>
  );
}

/** Kleiner Textknopf mit Rückfrage. */
function ConfirmForm({
  action,
  fields,
  question,
  label,
  danger,
}: {
  action: (formData: FormData) => Promise<void>;
  fields: Record<string, string>;
  question: string;
  label: string;
  danger?: boolean;
}) {
  return (
    <form
      action={action}
      onSubmit={(event) => {
        if (!window.confirm(question)) event.preventDefault();
      }}
    >
      {Object.entries(fields).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <button
        type="submit"
        className={`text-fine font-semibold underline underline-offset-4 ${danger ? "text-danger" : ""}`}
      >
        {label}
      </button>
    </form>
  );
}

export function DeleteEntryButton({ cardId, entryId, what }: { cardId: string; entryId: string; what: string }) {
  return (
    <ConfirmForm
      action={deleteEntryAction}
      fields={{ karte: cardId, eintrag: entryId }}
      question={`${what} von der Karte löschen?`}
      label="Löschen"
    />
  );
}

export function UnlinkButton({ cardId, bookingId }: { cardId: string; bookingId: string }) {
  return (
    <ConfirmForm
      action={unlinkBookingAction}
      fields={{ karte: cardId, termin: bookingId }}
      question="Gehört dieser Termin zu jemand anderem? Er bleibt im Kalender und verschwindet nur von dieser Karte."
      label="Gehört nicht hierher"
    />
  );
}

export function DeleteCardButton({ cardId, name }: { cardId: string; name: string }) {
  return (
    <ConfirmForm
      action={deleteStudentAction}
      fields={{ karte: cardId }}
      question={`Karte von ${name} endgültig löschen?\n\nAusbildungskarten müssen zwei Jahre aufbewahrt werden. Lösche sie nur, wenn sie doppelt oder falsch angelegt ist.`}
      label="Karte löschen"
      danger
    />
  );
}
