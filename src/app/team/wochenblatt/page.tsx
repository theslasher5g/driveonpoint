import type { Metadata } from "next";
import Link from "next/link";
import { asc } from "drizzle-orm";
import { PrintButton } from "@/components/print-button";
import { requirePermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { db } from "@/lib/db";
import { staff } from "@/lib/db/schema";
import { site } from "@/lib/site";
import { formatDuration } from "@/lib/training-plan";
import { DAY_AVERAGE_MINUTES, DAY_MAX_MINUTES, readTeachingDays, type SheetDay } from "@/lib/week-sheet";
import {
  addDays,
  formatDate,
  formatDayLong,
  isCalendarDay,
  todayInZurich,
  weekdayName,
  zurichWeekday,
} from "@/lib/time";
import { mondayOf } from "../kalender/dates";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Wochenblatt" };

/** Wie viele Wochen aufs Mal; die letzte Auswahl deckt die Aufbewahrungspflicht ab. */
const RANGES = [
  [1, "Eine Woche"],
  [4, "4 Wochen"],
  [13, "3 Monate"],
  [26, "6 Monate"],
  [53, "1 Jahr"],
  [105, "2 Jahre"],
] as const;

type Params = Promise<{ person?: string; woche?: string; wochen?: string }>;

export default async function WochenblattPage({ searchParams }: { searchParams: Params }) {
  const user = await requirePermission("kalender.ansehen");
  const params = await searchParams;

  // Auch abgeschaltete Konten: aufbewahren muss man zwei Jahre.
  const team = can(user.role, "verfuegbarkeit.alle")
    ? await db
        .select({ id: staff.id, name: staff.name, active: staff.active })
        .from(staff)
        .orderBy(asc(staff.name))
    : [];
  const person = team.find((entry) => entry.id === params.person) ?? { id: user.id, name: user.name };

  const today = todayInZurich();
  const thisMonday = mondayOf(today);
  const wanted = params.woche && isCalendarDay(params.woche) ? mondayOf(params.woche) : thisMonday;
  const monday = wanted > thisMonday ? thisMonday : wanted;
  const count = RANGES.find(([weeks]) => String(weeks) === params.wochen)?.[0] ?? 1;
  const from = addDays(monday, -7 * (count - 1));
  const to = addDays(monday, 6);

  const days = await readTeachingDays(person.id, from, to);
  const weeks = Array.from({ length: count }, (_, index) => days.slice(index * 7, index * 7 + 7));
  const long = days.filter((day) => day.practice > DAY_AVERAGE_MINUTES);
  const tooLong = long.filter((day) => day.practice > DAY_MAX_MINUTES);

  const link = (day: string) =>
    `/team/wochenblatt?${new URLSearchParams({
      ...(team.length > 0 ? { person: person.id } : {}),
      woche: day,
      ...(count > 1 ? { wochen: String(count) } : {}),
    })}`;

  return (
    <section className="shell py-10 md:py-14 print:p-0">
      <div className="lane max-w-4xl">
        <div className="print:hidden">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <h1 className="text-title">Wochenblatt</h1>
            <PrintButton />
          </div>
          <p className="text-slate mt-2 max-w-[62ch]">
            Erteilter Unterricht in Minuten, wie ihn die Fahrlehrerverordnung verlangt. Er kommt von selbst aus dem
            Kalender und den Ausbildungskarten. Fehlt eine Lektion, trag sie auf der Karte der Person nach.
          </p>

          <form className="mt-7 flex flex-wrap items-end gap-3" action="/team/wochenblatt">
            <input type="hidden" name="woche" value={monday} />
            {team.length > 0 && (
              <div>
                <label className="field-label" htmlFor="person">
                  Person
                </label>
                <select id="person" name="person" className="field" key={person.id} defaultValue={person.id}>
                  {team.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                      {entry.active ? "" : " (abgeschaltet)"}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className="field-label" htmlFor="wochen">
                Zeitraum
              </label>
              <select id="wochen" name="wochen" className="field" key={count} defaultValue={count}>
                {RANGES.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <button type="submit" className="btn btn-outline">
              Anzeigen
            </button>
          </form>

          <nav aria-label="Woche wechseln" className="mt-5 flex flex-wrap gap-x-6 gap-y-2 text-fine font-semibold">
            <Link href={link(addDays(monday, -7 * count))} className="underline underline-offset-4">
              Früher
            </Link>
            {monday < thisMonday && (
              <>
                <Link href={link(addDays(monday, 7 * count))} className="underline underline-offset-4">
                  Später
                </Link>
                <Link href={link(thisMonday)} className="underline underline-offset-4">
                  Aktuelle Woche
                </Link>
              </>
            )}
          </nav>

          {long.length > 0 && (
            <div className={`notice mt-6 ${tooLong.length > 0 ? "notice-error" : "notice-warn"}`}>
              {tooLong.length > 0 && (
                <p>
                  Über elf Stunden praktischer Unterricht: {tooLong.map((day) => formatDate(day.day)).join(", ")}. Erlaubt
                  sind höchstens elf Stunden pro Tag.
                </p>
              )}
              {long.length > tooLong.length && (
                <p className={tooLong.length > 0 ? "mt-2" : ""}>
                  Über neun Stunden praktischer Unterricht:{" "}
                  {long
                    .filter((day) => day.practice <= DAY_MAX_MINUTES)
                    .map((day) => formatDate(day.day))
                    .join(", ")}
                  . Das ist erlaubt, muss aber innert sechs Monaten auf durchschnittlich neun Stunden ausgeglichen
                  werden.
                </p>
              )}
            </div>
          )}
        </div>

        <div className="surface bg-paper p-5 md:p-7 mt-7 print:border-0 print:p-0 print:m-0 print:rounded-none print:overflow-visible">
          <div className="hidden print:flex justify-between gap-8 border-b-2 border-deep pb-3 mb-4 text-fine">
            <p className="text-section font-display font-bold">Wochenblatt</p>
            <p className="text-right">
              {site.claim} {site.name}
              <br />
              {site.contact.street}, {site.contact.zip} {site.contact.city}
            </p>
          </div>
          <h2 className="text-lg font-bold">{person.name}</h2>
          <p className="nums text-slate">
            {formatDate(from)} bis {formatDate(to)}
          </p>
          {count === 1 ? <OneWeek days={weeks[0]} today={today} /> : <ManyWeeks weeks={weeks} />}
          <p className="text-fine text-slate mt-4">
            Stand {formatDate(today)}. Ohne Nothilfekurse und ohne Termine, zu denen niemand erschienen ist.
          </p>
        </div>
      </div>
    </section>
  );
}

const sum = (days: SheetDay[], key: "practice" | "theory") => days.reduce((total, day) => total + day[key], 0);

const cell = "border border-rule print:border-deep/40 px-2.5 py-1.5 align-top";

function OneWeek({ days, today }: { days: SheetDay[]; today: string }) {
  const practice = sum(days, "practice");
  const theory = sum(days, "theory");
  return (
    <>
      <table className="nums w-full border-collapse mt-4 text-fine">
        <thead>
          <tr>
            <th scope="col" className={`${cell} text-left`}>
              Tag
            </th>
            <th scope="col" className={`${cell} text-right`}>
              Praxis
            </th>
            <th scope="col" className={`${cell} text-right`}>
              Theorie
            </th>
          </tr>
        </thead>
        <tbody>
          {days.map((day) => (
            <tr key={day.day}>
              <th scope="row" className={`${cell} text-left font-normal`}>
                <span className="font-semibold">{formatDayLong(day.day).replace(/ \d{4}$/, "")}</span>
                {day.day === today && <span className="text-slate"> (bis jetzt)</span>}
                {day.times.length > 0 && (
                  <span className="block text-slate">
                    {day.times
                      .map((time) => `${time.from}–${time.to}${time.kind === "theorie" ? " Theorie" : ""}`)
                      .join(", ")}
                  </span>
                )}
              </th>
              <td className={`${cell} text-right whitespace-nowrap`}>{day.practice} Min.</td>
              <td className={`${cell} text-right whitespace-nowrap`}>{day.theory} Min.</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="font-bold">
            <th scope="row" className={`${cell} text-left`}>
              Woche
            </th>
            <td className={`${cell} text-right whitespace-nowrap`}>{practice} Min.</td>
            <td className={`${cell} text-right whitespace-nowrap`}>{theory} Min.</td>
          </tr>
        </tfoot>
      </table>
      <p className="mt-3 font-semibold">
        Praxis {formatDuration(practice)}, Theorie {formatDuration(theory)}
      </p>
    </>
  );
}

/** Eine Zeile je Woche und Art, damit zwei Jahre auf wenige Seiten passen. */
function ManyWeeks({ weeks }: { weeks: SheetDay[][] }) {
  const all = weeks.flat();
  return (
    <>
      <div className="overflow-x-auto mt-4">
        <table className="nums w-full border-collapse text-fine">
          <caption className="text-left text-slate pb-2">Minuten pro Tag und Woche</caption>
          <thead>
            <tr>
              <th scope="col" className={`${cell} text-left`}>
                Woche ab
              </th>
              <th scope="col" className={`${cell} text-left`}>
                Art
              </th>
              {weeks[0].map((day) => (
                <th key={day.day} scope="col" className={`${cell} text-right`}>
                  {weekdayName(zurichWeekday(day.day), true)}
                </th>
              ))}
              <th scope="col" className={`${cell} text-right`}>
                Total
              </th>
            </tr>
          </thead>
          {weeks.map((days) => (
            <tbody key={days[0].day} className="break-inside-avoid">
              {(["practice", "theory"] as const).map((key) => (
                <tr key={key}>
                  {key === "practice" && (
                    <th scope="rowgroup" rowSpan={2} className={`${cell} text-left whitespace-nowrap`}>
                      {formatDate(days[0].day)}
                    </th>
                  )}
                  <th scope="row" className={`${cell} text-left font-normal`}>
                    {key === "practice" ? "Praxis" : "Theorie"}
                  </th>
                  {days.map((day) => (
                    <td key={day.day} className={`${cell} text-right`}>
                      {day[key]}
                    </td>
                  ))}
                  <td className={`${cell} text-right font-bold`}>{sum(days, key)}</td>
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      </div>
      <p className="mt-3 font-semibold">
        Zusammen: Praxis {formatDuration(sum(all, "practice"))}, Theorie {formatDuration(sum(all, "theory"))}
      </p>
    </>
  );
}
