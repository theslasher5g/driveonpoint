"use client";

/**
 * Angebot und Person beim Erfassen. Die Seite lädt sofort neu, sobald sich
 * etwas ändert: der Knopf dazwischen war bei jedem Anruf ein Tippen zu viel.
 */
export function OfferingPicker({
  offerings,
  angebot,
  team,
  person,
  day,
}: {
  offerings: { slug: string; name: string }[];
  angebot: string;
  /** Leer, wer nur für sich selbst einträgt. */
  team: { id: string; name: string }[];
  person: string;
  /** Im Kalender angetippter Tag; bleibt bei der Auswahl erhalten. */
  day?: string;
}) {
  const submit = (event: React.ChangeEvent<HTMLSelectElement>) => event.currentTarget.form?.requestSubmit();
  return (
    <form method="get" className="mt-8 grid gap-4 sm:grid-cols-2 items-end">
      {day && <input type="hidden" name="tag" value={day} />}
      <div>
        <label className="field-label" htmlFor="angebot">
          Angebot
        </label>
        <select id="angebot" name="angebot" className="field" key={angebot} defaultValue={angebot} onChange={submit}>
          {offerings.map((entry) => (
            <option key={entry.slug} value={entry.slug}>
              {entry.name}
            </option>
          ))}
        </select>
      </div>
      {team.length > 0 && (
        <div>
          <label className="field-label" htmlFor="person">
            Für
          </label>
          <select id="person" name="person" className="field" key={person} defaultValue={person} onChange={submit}>
            {team.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <noscript>
        <button type="submit" className="btn btn-outline">
          Freie Termine zeigen
        </button>
      </noscript>
    </form>
  );
}
