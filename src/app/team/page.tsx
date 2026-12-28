import { bookingParts, COURSE_MAX_OFFSET, expandByDay, lastStart } from "@/lib/course-parts";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { and, asc, eq, gte, isNull, lte, or, sql } from "drizzle-orm";
import { bookingTimes, isConfirmed, mayFallBetween } from "@/lib/booking";
import { PASSWORD_CHANGE_PAGE, requireUser } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { db } from "@/lib/db";
import {
  availabilityExceptions,
  availabilityRules,
  bookings,
  lessonTypes,
  staff,
  staffLessonTypes,
} from "@/lib/db/schema";
import { currentProblems, type Problem } from "@/lib/monitoring";
import { telHref } from "@/lib/phone";
import { AutoRefresh } from "@/components/auto-refresh";
import { BookingMenu, CourseMenu, type BookingMenuData } from "@/components/booking-menu";
import { CoursePeople } from "@/components/course-people";
import { customerHistories, describeHistory } from "@/lib/customer-history";
import { customersWithoutCard } from "@/lib/students";
import { waitlistsBetween } from "@/lib/waitlist";
import { toggleNoShowAction } from "./kalender/actions";
import { bookingMenuData, courseData, groupCourses } from "./kalender/booking-menu-data";
import { site } from "@/lib/site";
import {
  addDays,
  formatDayLong,
  todayInZurich,
  zurichDay,
  zurichTime,
  zurichToInstant,
} from "@/lib/time";

export const dynamic = "force-dynamic";

// absolute: die Vorlage aus dem Layout gilt nur für die Seiten darunter.
export const metadata: Metadata = { title: { absolute: `Übersicht — Team ${site.name}` } };

/**
 * Was bei einer Störung zu tun ist — die Meldung soll nicht nur sagen, was
 * klemmt, sondern auch, wo man ansetzt.
 */
const REMEDY: Record<Problem["key"], string> = {
  mail: "Zugangsdaten zum Mailserver in der .env prüfen (README, Abschnitt Mailversand).",
  stuendlich: "Auf dem Server prüfen, ob die Cron-Aufträge laufen (README, Wenn etwas stillsteht).",
  aufraeumen: "Auf dem Server prüfen, ob die Cron-Aufträge laufen (README, Wenn etwas stillsteht).",
};

/** So viele Termine der nächsten 7 Tage stehen einzeln da. */
const MAX_SHOWN = 60;

export default async function TeamDashboard({
  searchParams,
}: {
  searchParams: Promise<{ fehler?: string }>;
}) {
  const user = await requireUser();
  if (user.mustChangePassword) redirect(PASSWORD_CHANGE_PAGE);
  const { fehler } = await searchParams;

  const today = todayInZurich();
  const weekEnd = addDays(today, 6);
  const seesEveryone = can(user.role, "verfuegbarkeit.alle");

  // Die Liste ist begrenzt, damit eine volle Woche die Seite nicht sprengt;
  // gezählt wird trotzdem alles. Ein Kurs über mehrere Tage zählt an jedem,
  // auch wenn der erste schon vorbei ist.
  const weekStart = zurichToInstant(today, "00:00");
  const weekStop = zurichToInstant(weekEnd, "23:59");
  const inWeek = (at: Date) => at >= weekStart && at <= weekStop;
  const weekFilter = and(
    isConfirmed(),
    mayFallBetween(weekStart, weekStop),
    seesEveryone ? undefined : eq(bookings.staffId, user.id),
  );

  const [rows, ownOfferings, coveredOfferingIds, courseDateIds] = await Promise.all([
    db
      .select({
        id: bookings.id,
        reference: bookings.reference,
        ...bookingTimes,
        status: bookings.status,
        customerName: bookings.customerName,
        customerPhone: bookings.customerPhone,
        customerEmail: bookings.customerEmail,
        customerNote: bookings.customerNote,
        noShowAt: bookings.noShowAt,
        priceRappen: bookings.priceRappen,
        reviewConsent: bookings.reviewConsent,
        reviewRequestedAt: bookings.reviewRequestedAt,
        staffId: bookings.staffId,
        lessonTypeId: bookings.lessonTypeId,
        lessonName: lessonTypes.name,
        lessonSlug: lessonTypes.slug,
        lessonCapacity: lessonTypes.capacity,
        staffName: staff.name,
      })
      .from(bookings)
      .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
      .leftJoin(staff, eq(staff.id, bookings.staffId))
      .where(weekFilter)
      .orderBy(asc(bookings.startsAt)),
    // Die eigenen Angebote, um sie gegen die eingetragene Verfügbarkeit
    // abzugleichen — ohne Zeiten kann dort niemand buchen.
    db
      .select({ id: lessonTypes.id, name: lessonTypes.name, capacity: lessonTypes.capacity })
      .from(staffLessonTypes)
      .innerJoin(lessonTypes, eq(lessonTypes.id, staffLessonTypes.lessonTypeId))
      .where(and(eq(staffLessonTypes.staffId, user.id), eq(lessonTypes.active, true))),
    db
      .selectDistinct({ id: availabilityRules.lessonTypeId })
      .from(availabilityRules)
      .where(
        and(
          eq(availabilityRules.staffId, user.id),
          or(isNull(availabilityRules.validUntil), gte(availabilityRules.validUntil, today)),
        ),
      )
      .then((rows) => rows.map((row) => row.id)),
    // Künftige einzelne Daten: für Kurse die einzige Art, für Fahr- und
    // Schnupperstunden eine von zweien.
    db
      .selectDistinct({ id: availabilityExceptions.lessonTypeId })
      .from(availabilityExceptions)
      .where(
        and(
          eq(availabilityExceptions.staffId, user.id),
          eq(availabilityExceptions.available, true),
          gte(availabilityExceptions.day, today),
        ),
      )
      .then((rows) => rows.map((row) => row.id)),
  ]);

  const inThisWeek = expandByDay(rows)
    .map(({ part, partIndex, partCount, ...row }) => ({
      ...row,
      startsAt: part.startsAt,
      endsAt: part.endsAt,
      beginsAt: row.startsAt,
      lastStartsAt: lastStart(bookingParts(row)),
      part: partCount > 1 ? partIndex + 1 : null,
    }))
    .filter((entry) => inWeek(entry.startsAt))
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());

  const manages = can(user.role, "kalender.verwalten");
  const viewer = { id: user.id, name: user.name, manages };
  const [histories, waiting] = await Promise.all([
    customerHistories(rows),
    seesEveryone ? waitlistsBetween(zurichToInstant(addDays(today, -COURSE_MAX_OFFSET), "00:00"), weekStop) : [],
  ]);

  // Ein Kurstag ist ein Eintrag, egal wie viele angemeldet sind.
  const { singles, courses } = groupCourses(inThisWeek);
  const items = [
    ...singles.map((entry) => ({ key: `${entry.id}-${entry.part}`, entry, course: null })),
    ...courses.map(({ key, entries }) => ({
      key,
      entry: entries[0],
      course: courseData(entries, viewer, histories, waiting),
    })),
  ].sort((a, b) => a.entry.startsAt.getTime() - b.entry.startsAt.getTime());
  const weekTotal = items.length;
  const upcoming = items.slice(0, MAX_SHOWN);

  // Der eigene laufende oder nächste Termin, samt dem danach. Auch die
  // Leitung sieht hier ihre eigenen, nicht irgendeinen aus dem Team.
  const now = Date.now();
  const [next, following] = items.filter(
    ({ entry }) => entry.staffId === user.id && entry.endsAt.getTime() > now,
  );

  // Gedeckt ist ein Angebot durch eine Serie oder ein künftiges Datum —
  // bei Kursen wie bei Fahrstunden.
  const uncovered = ownOfferings.filter(
    (offering) => !coveredOfferingIds.includes(offering.id) && !courseDateIds.includes(offering.id),
  );

  // Stillstand beim Mailversand oder bei den Cron-Läufen — nur für die, die
  // etwas dagegen tun können. Fällt die Abfrage aus, fehlt nur der Hinweis.
  let problems: Problem[] = [];
  if (seesEveryone) {
    try {
      problems = await currentProblems();
    } catch (error) {
      console.error("Betriebsstatus konnte nicht gelesen werden:", error);
    }
  }

  const todays = upcoming.filter(({ entry }) => zurichDay(entry.startsAt) === today);

  // Nach Tagen gruppiert: "Heute", "Morgen", danach der Wochentag mit Datum.
  const byDay = new Map<string, typeof upcoming>();
  for (const item of upcoming) {
    const day = zurichDay(item.entry.startsAt);
    byDay.set(day, [...(byDay.get(day) ?? []), item]);
  }
  const dayLabel = (day: string) =>
    day === today ? "Heute" : day === addDays(today, 1) ? "Morgen" : formatDayLong(day).replace(/ \d{4}$/, "");

  // Wessen Angaben bald gelöscht werden, der braucht vorher eine Karte. Die
  // meisten entstehen nachts von selbst; hier stehen nur die unklaren Fälle.
  const cardDeadline = addDays(today, 10);
  const withoutCard = (await customersWithoutCard(user)).filter(
    (person) => person.next !== "nachts" && person.purgeDay <= cardDeadline,
  );

  const attention = problems.length + uncovered.length + withoutCard.length;

  return (
    <section className="shell band">
      <AutoRefresh />
      <div className="lane max-w-5xl">
        {fehler === "keine-berechtigung" && (
          <p role="alert" className="notice notice-error mb-6">
            Für diesen Bereich fehlt dir die Berechtigung.
          </p>
        )}

        <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-5">
          <div>
            <h1 className="text-title">Guten Tag, {user.name.split(" ")[0]}.</h1>
            <p className="text-slate mt-2">
              {formatDayLong(today).replace(/ \d{4}$/, "")}.{" "}
              {todays.length === 0
                ? "Heute steht nichts an"
                : `Heute ${todays.length === 1 ? "ein Termin" : `${todays.length} Termine`}`}
              , in den nächsten 7 Tagen {weekTotal === 1 ? "einer" : weekTotal}
              {seesEveryone ? " im ganzen Team" : ""}.
            </p>
          </div>
          {manages && (
            <Link href="/team/kalender/erfassen" className="btn btn-primary py-2.5 px-4">
              Termin erfassen
            </Link>
          )}
        </div>

        {/* Alles, was eine Reaktion braucht, an einer Stelle und mit dem
            nächsten Schritt — statt mehrerer gleich lauter Banner
            untereinander. */}
        {attention > 0 && (
          <div role={problems.length > 0 ? "alert" : undefined} className="surface bg-paper mt-8">
            <h2 className="text-fine font-bold px-5 pt-4 pb-3 border-b border-rule">
              Braucht deine Aufmerksamkeit
            </h2>
            <ul className="divide-y divide-rule">
              {problems.map((problem) => (
                <li key={problem.key} className="px-5 py-3.5 flex gap-3">
                  <span className="mt-1.5 w-2.5 h-2.5 rounded-full bg-danger shrink-0" aria-hidden="true" />
                  <div className="min-w-0 text-fine">
                    <p className="font-bold text-danger">{problem.title}</p>
                    <p className="text-slate mt-0.5 max-w-[72ch] break-words">{problem.detail}</p>
                    <p className="mt-1 font-semibold">{REMEDY[problem.key]}</p>
                  </div>
                </li>
              ))}
              {withoutCard.length > 0 && (
                <li className="px-5 py-3.5 flex gap-3 items-start">
                  <span className="mt-1.5 w-2.5 h-2.5 rounded-full bg-amber shrink-0" aria-hidden="true" />
                  <div className="min-w-0 text-fine flex-1 sm:flex sm:items-start sm:justify-between sm:gap-6">
                    <div>
                      <p className="font-bold">
                        {withoutCard.length === 1
                          ? "Jemand hat noch keine Ausbildungskarte"
                          : `${withoutCard.length} Personen haben noch keine Ausbildungskarte`}
                      </p>
                      <p className="text-slate mt-0.5">
                        Ihre Angaben werden ab {formatDayLong(withoutCard[0].purgeDay).replace(/ \d{4}$/, "")} gelöscht. Danach
                        lassen sich die Lektionen nicht mehr zuordnen.
                      </p>
                    </div>
                    <Link href="/team/ausbildung" className="btn btn-outline py-2 px-3.5 text-fine mt-2.5 sm:mt-0 shrink-0">
                      Karten anlegen
                    </Link>
                  </div>
                </li>
              )}
              {uncovered.length > 0 && (
                <li className="px-5 py-3.5 flex gap-3 items-start">
                  <span className="mt-1.5 w-2.5 h-2.5 rounded-full bg-amber shrink-0" aria-hidden="true" />
                  <div className="min-w-0 text-fine flex-1 sm:flex sm:items-start sm:justify-between sm:gap-6">
                    <div>
                      <p className="font-bold">
                        {uncovered.length === 1 ? "Ein Angebot ist" : `${uncovered.length} Angebote sind`} nicht buchbar
                      </p>
                      <p className="text-slate mt-0.5">
                        Für {uncovered.map((offering) => offering.name).join(", ")} hast du keine Zeit
                        eingetragen, deshalb kann dich dort niemand buchen.
                      </p>
                    </div>
                    <Link
                      href="/team/verfuegbarkeit"
                      className="btn btn-outline py-2 px-3.5 text-fine mt-2.5 sm:mt-0 shrink-0"
                    >
                      Zeiten eintragen
                    </Link>
                  </div>
                </li>
              )}
            </ul>
          </div>
        )}

        {next && (
          <NextCard
            item={next}
            menu={bookingMenuData(next.entry, viewer)}
            history={next.course ? null : describeHistory(histories.get(next.entry.id))}
            dayLabel={dayLabel(zurichDay(next.entry.startsAt))}
            isToday={zurichDay(next.entry.startsAt) === today}
            following={
              following && zurichDay(following.entry.startsAt) === zurichDay(next.entry.startsAt)
                ? `${zurichTime(following.entry.startsAt)} ${
                    following.course?.title ?? following.entry.customerName ?? "Angaben gelöscht"
                  }`
                : null
            }
          />
        )}

        <div className="flex items-baseline justify-between gap-4 mt-10 mb-3">
          <h2 className="text-section">{seesEveryone ? "Die nächsten 7 Tage im Team" : "Deine nächsten 7 Tage"}</h2>
          <Link href="/team/kalender?ansicht=woche" className="text-fine font-semibold text-signal-ink underline-offset-4 hover:underline shrink-0">
            Zum Kalender
          </Link>
        </div>

        {upcoming.length === 0 ? (
          <div className="surface bg-paper px-5 py-8 text-center">
            <p className="font-bold">In den nächsten 7 Tagen ist nichts gebucht.</p>
            <p className="text-slate text-fine mt-1">
              Prüfe, ob deine Zeiten eingetragen sind, damit dich Kundinnen und Kunden finden.
            </p>
            <Link href="/team/verfuegbarkeit" className="btn btn-outline py-2 px-3.5 text-fine mt-4">
              Verfügbarkeit ansehen
            </Link>
          </div>
        ) : (
          <div className="grid gap-4">
            {[...byDay.entries()].map(([day, entries]) => (
              <section key={day} className="surface bg-paper" aria-label={dayLabel(day)}>
                <Link
                  href={`/team/kalender?ansicht=woche&woche=${day}`}
                  className="flex items-baseline justify-between gap-4 px-5 pt-3.5 pb-2.5 border-b border-rule hover:bg-concrete/60 transition-colors"
                >
                  <h3 className={`text-fine font-bold ${day === today ? "text-signal-ink" : ""}`}>{dayLabel(day)}</h3>
                  <span className="text-fine text-slate">
                    {entries.length === 1 ? "1 Termin" : `${entries.length} Termine`}
                  </span>
                </Link>
                <ul className="divide-y divide-rule">
                  {entries.map(({ key, entry, course }) => {
                    const over = entry.endsAt.getTime() <= now;
                    return (
                      <li
                        key={key}
                        className="pl-5 pr-3 py-3 grid gap-x-4 grid-cols-[3.25rem_minmax(0,1fr)_auto] items-start"
                      >
                        <p className={`nums font-bold pt-1 ${over ? "text-slate" : ""}`}>
                          {zurichTime(entry.startsAt)}
                        </p>
                        <div className="min-w-0 pt-1">
                          <p className={`font-semibold leading-snug ${over ? "text-slate" : ""}`}>
                            {course ? (
                              <span className="nums">{course.title}</span>
                            ) : (
                              (entry.customerName ?? "Angaben gelöscht")
                            )}
                            <span className="font-normal text-slate">
                              {!course && ` ${entry.lessonName ?? "Termin"}`}
                              {entry.part && ` ${entry.part}. Kurstag`}
                              {course?.waitingLabel && `, ${course.waitingLabel}`}
                            </span>
                          </p>
                          {!course && entry.noShowAt && (
                            <p className="text-fine font-semibold text-danger">Nicht erschienen</p>
                          )}
                          {!course && entry.customerPhone && (
                            <a
                              href={telHref(entry.customerPhone)}
                              className="nums text-fine text-slate hover:text-signal-ink"
                            >
                              {entry.customerPhone}
                            </a>
                          )}
                          {!course && entry.customerNote && (
                            <p className="text-fine text-slate mt-1 max-w-[60ch]">«{entry.customerNote}»</p>
                          )}
                          {course && <CoursePeople data={course.people} />}
                          {seesEveryone && entry.staffName && (
                            <p className="text-fine text-slate mt-0.5">bei {entry.staffName}</p>
                          )}
                        </div>
                        {course ? (
                          course.menu && <CourseMenu data={course.menu} />
                        ) : (
                          <BookingMenu data={bookingMenuData(entry, viewer)} />
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}

        {weekTotal > upcoming.length && (
          <p className="text-slate text-fine mt-4">
            Dazu kommen {weekTotal - upcoming.length} weitere,{" "}
            <Link href="/team/kalender?ansicht=woche" className="font-semibold underline underline-offset-4">
              im Kalender
            </Link>
            .
          </p>
        )}
      </div>
    </section>
  );
}

/** "in 25 Minuten", "in 3 Stunden" — bei einem laufenden Termin, wie lange noch. */
function countdown(startsAt: Date, endsAt: Date): string {
  const minutes = (to: Date) => Math.max(1, Math.round((to.getTime() - Date.now()) / 60_000));
  if (startsAt.getTime() <= Date.now()) {
    const left = minutes(endsAt);
    return left > 90 ? `noch bis ${zurichTime(endsAt)}` : `noch ${left} ${left === 1 ? "Minute" : "Minuten"}`;
  }
  const until = minutes(startsAt);
  if (until <= 90) return `in ${until} ${until === 1 ? "Minute" : "Minuten"}`;
  return `in ${Math.round(until / 60)} Stunden`;
}

/**
 * Der eigene laufende oder nächste Termin, gross genug zum Bedienen am
 * Treffpunkt: anrufen, Verspätung melden, "nicht erschienen".
 */
function NextCard({
  item: { entry, course },
  menu,
  history,
  dayLabel,
  isToday,
  following,
}: {
  item: {
    entry: {
      id: string;
      startsAt: Date;
      endsAt: Date;
      part: number | null;
      customerName: string | null;
      customerPhone: string | null;
      customerNote: string | null;
      lessonName: string | null;
      noShowAt: Date | null;
    };
    course: ReturnType<typeof courseData> | null;
  };
  menu: BookingMenuData;
  history: { label: string | null; warnings: string[] } | null;
  dayLabel: string;
  isToday: boolean;
  following: string | null;
}) {
  const running = entry.startsAt.getTime() <= Date.now();
  return (
    <section className="surface bg-paper mt-8 p-5 md:p-6" aria-label={running ? "Läuft gerade" : "Dein nächster Termin"}>
      <p className="text-fine font-bold text-signal-ink">
        {running ? "Läuft gerade" : "Dein nächster Termin"}
        <span className="font-semibold text-slate">
          , {isToday ? countdown(entry.startsAt, entry.endsAt) : dayLabel}
        </span>
      </p>
      <p className="font-display text-2xl md:text-3xl font-bold leading-tight mt-2">
        <span className="nums">{zurichTime(entry.startsAt)}</span>{" "}
        {course ? <span className="nums">{course.title}</span> : (entry.customerName ?? "Angaben gelöscht")}
      </p>
      <p className="text-slate mt-1">
        {course
          ? [entry.part && `${entry.part}. Kurstag`, `bis ${zurichTime(entry.endsAt)} Uhr`].filter(Boolean).join(", ")
          : `${entry.lessonName ?? "Termin"} bis ${zurichTime(entry.endsAt)} Uhr`}
        {history?.label && `, ${history.label}`}
      </p>
      {history?.warnings.map((warning) => (
        <p key={warning} className="text-fine font-semibold text-danger mt-1">
          {warning}
        </p>
      ))}
      {!course && entry.customerNote && <p className="mt-2 max-w-[60ch]">«{entry.customerNote}»</p>}
      {!course && entry.noShowAt && <p className="font-semibold text-danger mt-2">Nicht erschienen</p>}

      {course ? (
        <CoursePeople data={course.people} />
      ) : (
        <div className="flex flex-wrap gap-2.5 mt-4">
          {entry.customerPhone && (
            <a href={telHref(entry.customerPhone)} className="btn btn-primary py-2.5 px-4">
              Anrufen
            </a>
          )}
          {menu.card && (
            <Link href={`/team/ausbildung/neu?termin=${entry.id}`} className="btn btn-outline py-2.5 px-4">
              Ausbildungskarte
            </Link>
          )}
          {menu.late && (
            <a href={menu.late} className="btn btn-outline py-2.5 px-4">
              SMS: 10 Min. später
            </a>
          )}
          {menu.noShow && (
            <form action={toggleNoShowAction}>
              <input type="hidden" name="id" value={entry.id} />
              <button type="submit" className="btn btn-outline py-2.5 px-4">
                {menu.noShow === "markiert" ? "Doch erschienen" : "Nicht erschienen"}
              </button>
            </form>
          )}
        </div>
      )}
      {following && <p className="nums text-fine text-slate mt-4 pt-3 border-t border-rule">Danach: {following}</p>}
    </section>
  );
}
