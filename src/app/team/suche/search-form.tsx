"use client";

import Link from "next/link";
import { useActionState } from "react";
import { telHref } from "@/lib/phone";
import { searchAction, type SearchResult, type SearchState } from "./actions";

export function SearchForm({ limit, retentionDays }: { limit: number; retentionDays: number }) {
  const [state, action, pending] = useActionState<SearchState, FormData>(searchAction, {});
  const upcoming = state.upcoming ?? [];
  const past = state.past ?? [];
  const waiting = state.waiting ?? [];
  const searched = state.upcoming !== undefined;
  const nothing = searched && upcoming.length + past.length + waiting.length === 0;

  return (
    <>
      <form action={action} role="search" className="mt-8 flex flex-wrap gap-3 items-end max-w-xl">
        <div className="flex-1 min-w-[14rem]">
          <label className="field-label" htmlFor="suche">
            Name, Telefonnummer oder Referenz
          </label>
          <input
            id="suche"
            name="suche"
            type="search"
            className="field"
            maxLength={80}
            required
            autoFocus
            autoComplete="off"
            enterKeyHint="search"
            key={state.query}
            defaultValue={state.query}
          />
        </div>
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? "Sucht …" : "Suchen"}
        </button>
      </form>

      <div aria-live="polite" className="mt-8">
        {state.error && <p className="notice notice-error">{state.error}</p>}
        {nothing && (
          <p className="text-slate max-w-[60ch]">
            Nichts gefunden zu «{state.query}». Angaben werden {retentionDays} Tage nach dem Termin gelöscht, ältere
            Termine lassen sich deshalb nicht mehr finden.
          </p>
        )}
        <Results title="Kommende Termine" results={upcoming} limit={limit} />
        <Results title="Warteliste" results={waiting} limit={limit} />
        <Results title="Vergangene Termine" results={past} limit={limit} />
      </div>
    </>
  );
}

function Results({ title, results, limit }: { title: string; results: SearchResult[]; limit: number }) {
  if (results.length === 0) return null;
  return (
    <section className="mb-8">
      <h2 className="text-section mb-3">{title}</h2>
      <ul className="surface bg-paper divide-y divide-rule">
        {results.map((entry) => (
          <li key={entry.id} className="px-5 py-3.5 sm:flex sm:items-start sm:justify-between sm:gap-6">
            <div className="min-w-0">
              <p className="font-semibold leading-snug">
                {entry.name}
                {entry.note && (
                  <span className={`font-normal ${entry.note === "nicht erschienen" ? "text-danger" : "text-slate"}`}>
                    {" "}
                    ({entry.note})
                  </span>
                )}
              </p>
              <p className={`nums text-fine ${entry.cancelled ? "line-through text-slate" : ""}`}>{entry.when}</p>
              <p className="text-fine text-slate">
                {entry.lessonName}
                {entry.staffName && ` bei ${entry.staffName}`}
              </p>
            </div>
            <div className="text-fine mt-2 sm:mt-0 sm:text-right shrink-0 space-y-1">
              {entry.phone && (
                <a href={telHref(entry.phone)} className="nums font-semibold text-signal-ink block">
                  {entry.phone}
                </a>
              )}
              {entry.email && (
                <a href={`mailto:${entry.email}`} className="text-slate block break-all">
                  {entry.email}
                </a>
              )}
              <p className="flex flex-wrap gap-x-4 sm:justify-end">
                <Link
                  href={`/team/kalender?ansicht=woche&woche=${entry.day}`}
                  className="font-semibold underline underline-offset-4"
                >
                  Im Kalender
                </Link>
                {entry.card && (
                  <Link
                    href={`/team/ausbildung/neu?termin=${entry.id}`}
                    className="font-semibold underline underline-offset-4"
                  >
                    Ausbildungskarte
                  </Link>
                )}
                {entry.movable && (
                  <Link
                    href={`/team/kalender/verschieben?id=${entry.id}`}
                    className="font-semibold underline underline-offset-4"
                  >
                    Verschieben
                  </Link>
                )}
              </p>
            </div>
          </li>
        ))}
      </ul>
      {results.length >= limit && (
        <p className="text-fine text-slate mt-2">Es gibt noch mehr Treffer. Suche genauer, um sie zu sehen.</p>
      )}
    </section>
  );
}
