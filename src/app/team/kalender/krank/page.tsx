import type { Metadata } from "next";
import Link from "next/link";
import { asc, eq } from "drizzle-orm";
import { requirePermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { partLabel } from "@/lib/course-parts";
import { db } from "@/lib/db";
import { staff } from "@/lib/db/schema";
import { affectedTerms, substitutesFor } from "@/lib/substitute";
import { addDays, daysBetween, formatDayLong, formatDayShort, isCalendarDay, todayInZurich } from "@/lib/time";
import { markAbsentAction } from "./actions";
import { MAX_DAYS } from "./limits";
import { SickForm, type SickTerm } from "./sick-form";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Jemand fällt aus" };

type Params = Promise<{ person?: string; von?: string; bis?: string }>;

export default async function KrankPage({ searchParams }: { searchParams: Params }) {
  const user = await requirePermission("kalender.verwalten");
  const params = await searchParams;
  const today = todayInZurich();

  const team = can(user.role, "verfuegbarkeit.alle")
    ? await db.select({ id: staff.id, name: staff.name }).from(staff).where(eq(staff.active, true)).orderBy(asc(staff.name))
    : [{ id: user.id, name: user.name }];
  const person = team.find((entry) => entry.id === params.person) ?? (team.length === 1 ? team[0] : undefined);

  const from = params.von && isCalendarDay(params.von) && params.von > today ? params.von : today;
  const wanted = params.bis && isCalendarDay(params.bis) && params.bis >= from ? params.bis : from;
  const to = daysBetween(from, wanted) >= MAX_DAYS ? addDays(from, MAX_DAYS - 1) : wanted;

  const found = person ? await affectedTerms({ staffId: person.id, from, to }) : null;
  const terms: SickTerm[] = found
    ? await Promise.all(
        found.terms.map(async (term): Promise<SickTerm> => {
          const course = term.lessonType.capacity > 1;
          // Bei einem Kurs der Tag, um den es geht, nicht der Kursbeginn.
          const index = Math.max(0, term.parts.findIndex((part) => part.day >= from && part.day <= to));
          const part = term.parts[index];
          return {
            id: term.id,
            when: `${formatDayShort(part.day)}, ${part.time}–${part.endTime} Uhr`,
            title: course ? term.lessonType.name : (term.participants[0].name ?? "Angaben gelöscht"),
            detail: course ? partLabel(index, term.parts.length) || null : term.lessonType.name,
            course,
            started: term.started,
            covered: term.covered || found.daysWithoutAbsence.includes(part.day),
            people: term.participants.map((entry) => ({ ...entry, name: entry.name ?? "Angaben gelöscht" })),
            substitutes: person ? await substitutesFor(term, person.id) : [],
          };
        }),
      )
    : [];

  return (
    <section className="shell py-10 md:py-14">
      <div className="lane max-w-4xl">
        <h1 className="text-title">Jemand fällt aus</h1>
        <p className="text-slate mt-2 max-w-[60ch]">
          Alle Termine dieser Tage auf einer Seite: Vertretung einteilen, verschieben oder absagen.
        </p>

        <form method="get" className="mt-8 grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto_auto_auto] items-end">
          <div>
            <label className="field-label" htmlFor="person">
              Wer
            </label>
            <select id="person" name="person" className="field" key={person?.id} defaultValue={person?.id ?? ""} required>
              {!person && (
                <option value="" disabled>
                  Bitte wählen
                </option>
              )}
              {team.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="field-label" htmlFor="von">
              Von
            </label>
            <input id="von" name="von" type="date" className="field" min={today} key={from} defaultValue={from} required />
          </div>
          <div>
            <label className="field-label" htmlFor="bis">
              Bis
            </label>
            <input id="bis" name="bis" type="date" className="field" min={today} key={to} defaultValue={to} required />
          </div>
          <button type="submit" className="btn btn-outline">
            Anzeigen
          </button>
        </form>

        {person && found && (
          <div className="mt-10">
            <h2 className="text-section mb-4">
              {person.name}, {from === to ? formatDayLong(from) : `${formatDayShort(from)} bis ${formatDayShort(to)}`}
            </h2>

            {found.daysWithoutAbsence.length > 0 && (
              <form action={markAbsentAction} className="notice notice-warn mb-6">
                <input type="hidden" name="person" value={person.id} />
                <input type="hidden" name="von" value={from} />
                <input type="hidden" name="bis" value={to} />
                <p className="max-w-[62ch]">
                  {from === to ? "An diesem Tag" : "An einigen dieser Tage"} ist noch keine Abwesenheit
                  eingetragen. Zeiten, die frei werden, können sonst sofort wieder online gebucht werden.
                </p>
                <button type="submit" className="btn btn-outline py-2 px-3.5 text-fine mt-3">
                  Ganztags abwesend eintragen
                </button>
              </form>
            )}

            {terms.length === 0 && <p className="text-slate mb-6">In dieser Zeit steht kein Termin mehr an.</p>}
            <SickForm key={`${person.id}-${from}-${to}`} person={person.id} from={from} to={to} terms={terms} />
          </div>
        )}

        <Link
          href={`/team/kalender?ansicht=woche&woche=${from}`}
          className="inline-block text-fine font-bold text-signal-ink underline underline-offset-4 mt-8"
        >
          Zum Kalender
        </Link>
      </div>
    </section>
  );
}
