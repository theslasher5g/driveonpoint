"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { telHref } from "@/lib/phone";
import { resolveAbsenceAction, type SickState } from "./actions";

export type SickTerm = {
  id: string;
  when: string;
  title: string;
  detail: string | null;
  course: boolean;
  started: boolean;
  covered: boolean;
  people: { id: string; name: string; phone: string | null; hasEmail: boolean; pending: boolean }[];
  substitutes: { id: string; name: string; outsideHours: boolean }[];
};

/** Vertretung, sonst Absage. Kurse und Termine ausserhalb der Abwesenheit bleiben, bis jemand wählt. */
function suggestion(term: SickTerm): string {
  if (!term.covered || term.started) return "";
  const best = term.substitutes.find((person) => !person.outsideHours);
  return best?.id ?? (term.course ? "" : "absagen");
}

export function SickForm({ person, from, to, terms }: { person: string; from: string; to: string; terms: SickTerm[] }) {
  const [state, action, pending] = useActionState<SickState, FormData>(resolveAbsenceAction, {});
  const [choices, setChoices] = useState<Record<string, string>>({});
  const choiceOf = (term: SickTerm) => {
    const chosen = choices[term.id];
    // Wer eben noch frei war, kann inzwischen vergeben sein.
    if (chosen === "" || chosen === "absagen" || term.substitutes.some((entry) => entry.id === chosen)) return chosen;
    return suggestion(term);
  };

  const cancelling = terms.filter((term) => choiceOf(term) === "absagen");
  const handing = terms.filter((term) => !["", "absagen"].includes(choiceOf(term)));
  const silent = cancelling.filter((term) => !term.people[0]?.hasEmail);
  const summary = [
    handing.length > 0 && `${handing.length} ${handing.length === 1 ? "Termin" : "Termine"} übergeben`,
    cancelling.length > 0 && `${cancelling.length} ${cancelling.length === 1 ? "Termin" : "Termine"} absagen`,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <>
      <Outcome state={state} />
      {terms.length > 0 && (
        <form
          action={action}
          onSubmit={(event) => {
            const text =
              `${summary}?` +
              (cancelling.length > silent.length ? "\n\nWer eine Mailadresse hat, bekommt eine Absagemail." : "") +
              (silent.length > 0
                ? `\n\nOhne Mailadresse, bitte anrufen: ${silent.map((term) => term.people[0]?.name).join(", ")}`
                : "");
            if (!window.confirm(text)) event.preventDefault();
          }}
        >
          <input type="hidden" name="person" value={person} />
          <input type="hidden" name="von" value={from} />
          <input type="hidden" name="bis" value={to} />
          <ul className="surface bg-paper divide-y divide-rule">
            {terms.map((term) => (
              <li key={term.id} className="px-5 py-4 sm:grid sm:grid-cols-[minmax(0,1fr)_17rem] sm:gap-6">
                <div className="min-w-0">
                  <p className="nums text-fine font-bold">{term.when}</p>
                  <p className="font-semibold leading-snug">{term.title}</p>
                  {term.detail && <p className="text-fine text-slate">{term.detail}</p>}
                  {!term.covered && !term.started && (
                    <p className="text-fine text-slate">Liegt ausserhalb der eingetragenen Abwesenheit.</p>
                  )}
                  {term.course ? (
                    <details className="mt-1 text-fine" open={term.started}>
                      <summary className="cursor-pointer font-semibold text-signal-ink">
                        {term.people.length === 1 ? "1 Anmeldung" : `${term.people.length} Anmeldungen`}
                      </summary>
                      <ul className="mt-1 space-y-1">
                        {term.people.map((entry) => (
                          <li key={entry.id}>
                            {entry.name} <Phone phone={entry.phone} />
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : (
                    <p className="text-fine">
                      <Phone phone={term.people[0]?.phone ?? null} />
                      {!term.people[0]?.hasEmail && (
                        <span className="font-semibold text-danger"> Keine Mailadresse, bitte anrufen</span>
                      )}
                    </p>
                  )}
                </div>

                <div className="mt-3 sm:mt-0">
                  {term.started ? (
                    <p className="text-fine text-slate">
                      Der Kurs läuft schon. Sprich die Vertretung für diesen Kurstag direkt ab. Fällt er aus,
                      ruf die Angemeldeten an.
                    </p>
                  ) : (
                    <>
                      <label className="field-label" htmlFor={`wahl-${term.id}`}>
                        Lösung
                      </label>
                      <select
                        id={`wahl-${term.id}`}
                        name={`wahl-${term.id}`}
                        className="field"
                        value={choiceOf(term)}
                        onChange={(event) => setChoices((before) => ({ ...before, [term.id]: event.target.value }))}
                      >
                        <option value="">Noch offen lassen</option>
                        {term.substitutes.map((entry) => (
                          <option key={entry.id} value={entry.id}>
                            {entry.name} übernimmt{entry.outsideHours ? " (keine Zeit eingetragen)" : ""}
                          </option>
                        ))}
                        {!term.course && <option value="absagen">Absagen</option>}
                      </select>
                      {term.substitutes.length === 0 && (
                        <p className="field-hint">Niemand anders hat zu dieser Zeit frei.</p>
                      )}
                      <p className="text-fine mt-2 flex flex-wrap gap-x-4">
                        {term.course ? (
                          <>
                            <ActionLink href={`/team/kalender/kurs-verschieben?id=${term.id}`}>
                              Kurs verschieben
                            </ActionLink>
                            <ActionLink href={`/team/kalender/kurs-absagen?id=${term.id}`}>Kurs absagen</ActionLink>
                          </>
                        ) : (
                          !term.people[0]?.pending && (
                            <ActionLink href={`/team/kalender/verschieben?id=${term.id}`}>
                              Lieber verschieben
                            </ActionLink>
                          )
                        )}
                      </p>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {terms.some((term) => !term.started) && (
            <button type="submit" className="btn btn-primary mt-6" disabled={pending || !summary}>
              {pending ? "Wird erledigt …" : summary || "Noch nichts gewählt"}
            </button>
          )}
        </form>
      )}
    </>
  );
}

function Outcome({ state }: { state: SickState }) {
  if (state.error) {
    return (
      <p role="alert" className="notice notice-error mb-6">
        {state.error}
      </p>
    );
  }
  const { handedOver = 0, cancelled = 0, failed = [], calls = [] } = state;
  if (handedOver + cancelled + failed.length === 0) return null;
  return (
    <div className="space-y-4 mb-6" role="status">
      {handedOver + cancelled > 0 && (
        <p className="notice notice-success">
          {[handedOver > 0 && `${handedOver} übergeben`, cancelled > 0 && `${cancelled} abgesagt`]
            .filter(Boolean)
            .join(", ")}
          .
        </p>
      )}
      {calls.length > 0 && (
        <div className="notice notice-warn">
          <p>Hier ging keine Absagemail raus, bitte anrufen:</p>
          <ul className="mt-2 space-y-1 font-normal">
            {calls.map((entry) => (
              <li key={`${entry.name}-${entry.when}`} className="nums">
                {entry.when}, {entry.name} <Phone phone={entry.phone} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {failed.length > 0 && (
        <div className="notice notice-error">
          <p>Das hat nicht geklappt:</p>
          <ul className="mt-2 space-y-1 font-normal">
            {failed.map((entry) => (
              <li key={entry}>{entry}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Phone({ phone }: { phone: string | null }) {
  if (!phone) return null;
  return (
    <a href={telHref(phone)} className="nums font-semibold text-signal-ink whitespace-nowrap">
      {phone}
    </a>
  );
}

function ActionLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="font-semibold underline underline-offset-4">
      {children}
    </Link>
  );
}
