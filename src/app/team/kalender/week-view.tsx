import { bookingParts, COURSE_MAX_OFFSET, expandByDay, lastStart, sessionDays } from "@/lib/course-parts";
import Link from "next/link";
import { and, eq, gte, inArray, lte, or } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  availabilityExceptions,
  availabilityRules,
  bookings,
  lessonTypes,
  staff,
  staffLessonTypes,
} from "@/lib/db/schema";
import { bookingTimes, mayFallBetween, occupiesTime } from "@/lib/booking";
import { ruleAppliesOn } from "@/lib/availability-rules";
import { customerHistories, describeHistory, type CustomerHistory } from "@/lib/customer-history";
import { waitlistsBetween } from "@/lib/waitlist";
import { bookingMenuData, courseData, groupCourses, shortLesson, type CourseData, type Viewer } from "./booking-menu-data";
import { telHref } from "@/lib/phone";
import {
  addDays,
  formatTimeSpan,
  minutesSinceMidnight,
  todayInZurich,
  weekdayName,
  zurichDay,
  zurichTime,
  zurichToInstant,
  zurichWeekday,
} from "@/lib/time";
import { BookingMenu, CourseMenu } from "@/components/booking-menu";
import { CoursePeople } from "@/components/course-people";
import { DeleteExceptionButton } from "@/components/availability-delete";

type Entry = {
  id: string;
  startsAt: Date;
  endsAt: Date;
  status: string;
  noShowAt: Date | null;
  cancelledBy: string | null;
  customerName: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  customerNote: string | null;
  staffId: string | null;
  staffName: string | null;
  lessonTypeId: string | null;
  lessonName: string | null;
  lessonSlug: string | null;
  lessonCapacity: number | null;
  priceRappen: number;
  reviewConsent: boolean;
  reviewRequestedAt: Date | null;
  /** Beginn des ganzen Termins, auch auf der Karte des 2. Kurstags. */
  beginsAt: Date;
  /** Kurs über zwei Tage: 1. oder 2. Kurstag; sonst null. */
  part: number | null;
  /** Letzter Kurstag, für die Bitte um eine Bewertung. */
  lastStartsAt: Date;
};

/** Ein Verfügbarkeitsfenster einer Person — mehrere Angebote zur selben Zeit zusammengefasst. */
type FreeBlock = {
  staffId: string;
  from: string;
  to: string;
  lessons: string[];
  /** Zum Erfassen, mit Person, Tag und Angebot schon ausgefüllt. */
  href: string;
};

type FreeLesson = {
  /** null: Zusatzzeit für alle Angebote. */
  id: string | null;
  slug: string | null;
  name: string;
  capacity: number;
};

type Item =
  | { kind: "frei"; start: number; block: FreeBlock }
  | { kind: "abwesend"; start: number; absence: Absence }
  | { kind: "termin"; start: number; entry: Entry }
  | { kind: "kurs"; start: number; key: string; entry: Entry; course: CourseData };

type Absence = {
  id: string;
  staffId: string;
  startTime: string;
  endTime: string;
  note: string | null;
};

/**
 * Die Wochenansicht im Team-Kalender.
 *
 * Freie Zeit, Abwesenheit und gebuchte Termine stehen chronologisch in einer
 * Spalte, sehen aber grundverschieden aus (siehe .cal-* in globals.css) —
 * vorher waren Verfügbarkeit und Termine beides graue Kästen und kaum
 * auseinanderzuhalten. Abgesagte Termine rutschen als einzelne Zeile ans
 * Ende des Tages, statt mitten im Tag so viel Platz zu brauchen wie ein
 * echter Termin.
 */
export async function WeekView({
  start,
  visibleIds,
  seesEveryone,
  viewer,
  mayEditAvailability,
}: {
  start: string;
  visibleIds: string[];
  focus?: string;
  seesEveryone: boolean;
  viewer: Viewer;
  mayEditAvailability: boolean;
}) {
  const end = addDays(start, 6);
  const days = Array.from({ length: 7 }, (_, index) => addDays(start, index));
  const today = todayInZurich();
  const { manages } = viewer;

  const [entries, rules, exceptions, people, offerings] = await Promise.all([
    db
      .select({
        id: bookings.id,
        ...bookingTimes,
        status: bookings.status,
        noShowAt: bookings.noShowAt,
        cancelledBy: bookings.cancelledBy,
        customerName: bookings.customerName,
        customerEmail: bookings.customerEmail,
        customerPhone: bookings.customerPhone,
        customerNote: bookings.customerNote,
        staffId: bookings.staffId,
        staffName: staff.name,
        lessonTypeId: bookings.lessonTypeId,
        lessonName: lessonTypes.name,
        lessonSlug: lessonTypes.slug,
        lessonCapacity: lessonTypes.capacity,
        priceRappen: bookings.priceRappen,
        reviewConsent: bookings.reviewConsent,
        reviewRequestedAt: bookings.reviewRequestedAt,
      })
      .from(bookings)
      .leftJoin(staff, eq(staff.id, bookings.staffId))
      .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
      .where(
        and(
          inArray(bookings.staffId, visibleIds),
          // Abgesagte bleiben sichtbar, verfallene Anfragen (nie per Mail
          // bestätigt) dagegen nicht.
          or(eq(bookings.status, "abgesagt"), occupiesTime()),
          mayFallBetween(zurichToInstant(start, "00:00"), zurichToInstant(end, "23:59")),
        ),
      ),
    db
      .select({
        staffId: availabilityRules.staffId,
        lessonTypeId: availabilityRules.lessonTypeId,
        frequency: availabilityRules.frequency,
        weekday: availabilityRules.weekday,
        startTime: availabilityRules.startTime,
        endTime: availabilityRules.endTime,
        secondDayOffset: availabilityRules.secondDayOffset,
        secondStartTime: availabilityRules.secondStartTime,
        secondEndTime: availabilityRules.secondEndTime,
        furtherDays: availabilityRules.furtherDays,
        validFrom: availabilityRules.validFrom,
        validUntil: availabilityRules.validUntil,
        lessonName: lessonTypes.name,
        lessonSlug: lessonTypes.slug,
        lessonCapacity: lessonTypes.capacity,
      })
      .from(availabilityRules)
      .innerJoin(lessonTypes, eq(lessonTypes.id, availabilityRules.lessonTypeId))
      // Nur was auch buchbar ist, dieselben Bedingungen wie in findSlots:
      // Angebot aktiv und der Person zugeteilt. Vorher erschienen hier
      // Zeiten, die auf der Seite Verfügbarkeit gar nicht mehr zu sehen waren.
      .innerJoin(
        staffLessonTypes,
        and(
          eq(staffLessonTypes.staffId, availabilityRules.staffId),
          eq(staffLessonTypes.lessonTypeId, availabilityRules.lessonTypeId),
        ),
      )
      .where(
        and(
          inArray(availabilityRules.staffId, visibleIds),
          eq(lessonTypes.active, true),
        ),
      ),
    db
      .select({
        id: availabilityExceptions.id,
        staffId: availabilityExceptions.staffId,
        day: availabilityExceptions.day,
        startTime: availabilityExceptions.startTime,
        endTime: availabilityExceptions.endTime,
        secondDayOffset: availabilityExceptions.secondDayOffset,
        secondStartTime: availabilityExceptions.secondStartTime,
        secondEndTime: availabilityExceptions.secondEndTime,
        furtherDays: availabilityExceptions.furtherDays,
        available: availabilityExceptions.available,
        cancelledSession: availabilityExceptions.cancelledSession,
        note: availabilityExceptions.note,
        lessonTypeId: availabilityExceptions.lessonTypeId,
        lessonName: lessonTypes.name,
        lessonSlug: lessonTypes.slug,
        lessonCapacity: lessonTypes.capacity,
        lessonActive: lessonTypes.active,
      })
      .from(availabilityExceptions)
      .leftJoin(lessonTypes, eq(lessonTypes.id, availabilityExceptions.lessonTypeId))
      .where(
        and(
          inArray(availabilityExceptions.staffId, visibleIds),
          // Auch Kurse, die vorher beginnen und hier noch einen Kurstag haben.
          gte(availabilityExceptions.day, addDays(start, -COURSE_MAX_OFFSET)),
          lte(availabilityExceptions.day, end),
        ),
      ),
    db.select({ id: staff.id, name: staff.name }).from(staff).where(inArray(staff.id, visibleIds)),
    db
      .select({ staffId: staffLessonTypes.staffId, lessonTypeId: staffLessonTypes.lessonTypeId })
      .from(staffLessonTypes)
      .where(inArray(staffLessonTypes.staffId, visibleIds)),
  ]);

  const assigned = new Set(offerings.map((row) => `${row.staffId}|${row.lessonTypeId}`));
  const histories = await customerHistories(entries.filter((entry) => entry.status !== "abgesagt"));
  // Wartelisten gehören zu keinem Konto, nur wer alle sieht oder Termine
  // verwaltet, kann damit etwas anfangen. Ab dem frühesten Kursbeginn, damit
  // die Warteliste auch an der Karte des 2. Kurstags steht.
  const waiting =
    seesEveryone || manages
      ? await waitlistsBetween(zurichToInstant(addDays(start, -COURSE_MAX_OFFSET), "00:00"), zurichToInstant(end, "23:59"))
      : [];

  // Ein Kurs über mehrere Tage erscheint an jedem davon.
  const shown = expandByDay(entries).map(({ part, partIndex, partCount, ...booking }): Entry => ({
    ...booking,
    startsAt: part.startsAt,
    endsAt: part.endsAt,
    beginsAt: booking.startsAt,
    lastStartsAt: lastStart(bookingParts(booking)),
    part: partCount > 1 ? partIndex + 1 : null,
  }));

  // Ein Kurs mit Anmeldungen steht schon als Karte da; daneben nochmals
  // "Verfügbar" zur selben Zeit wäre doppelt.
  const booked = new Set(
    entries
      .filter((entry) => entry.status !== "abgesagt" && (entry.lessonCapacity ?? 1) > 1)
      .map((entry) => `${entry.staffId}|${entry.lessonTypeId}|${entry.startsAt.getTime()}`),
  );
  const nameOf = new Map(people.map((person) => [person.id, person.name]));
  // Wer nur den eigenen Kalender sieht, muss seinen Namen nicht auf jeder Karte lesen.
  const showPerson = seesEveryone;

  return (
    <div>
      <Legend manages={manages} />

      {/* Ab md sieben Spalten mit Mindestbreite und bei Bedarf seitlich
          scrollbar: bei md:grid-cols-7 wurden die Spalten auf einem Tablet
          so schmal, dass Namen mitten im Wort umbrachen. */}
      <div className="mt-4 md:overflow-x-auto md:pb-2">
      <div className="grid gap-2.5 md:grid-cols-[repeat(7,minmax(9.25rem,1fr))]">
        {days.map((day) => {
          const weekday = zurichWeekday(day);
          const isToday = day === today;

          // Freie Fenster je Person und Zeit zusammenfassen: dieselbe Person
          // von 8 bis 12 für drei Angebote ist ein Block, nicht drei.
          const free = new Map<string, FreeBlock>();
          const addFree = (
            staffId: string,
            { start: rawFrom, end: rawTo }: { start: string; end: string },
            lesson: FreeLesson,
            begins: { day: string; time: string },
          ) => {
            const from = rawFrom.slice(0, 5);
            const to = rawTo.slice(0, 5);
            const isCourse = lesson.capacity > 1;
            const beginsAt = zurichToInstant(begins.day, begins.time.slice(0, 5));
            if (isCourse && booked.has(`${staffId}|${lesson.id}|${beginsAt.getTime()}`)) return;

            const key = `${staffId}|${from}|${to}`;
            const query = new URLSearchParams({ person: staffId, tag: begins.day });
            if (lesson.slug) query.set("angebot", lesson.slug);
            // Ein Kurs hat genau eine Zeit, da ist nichts mehr zu wählen.
            if (isCourse) query.set("zeit", begins.time.slice(0, 5));
            const href = `/team/kalender/erfassen?${query}`;
            const block = free.get(key) ?? { staffId, from, to, lessons: [], href };
            if (!block.lessons.includes(lesson.name)) block.lessons.push(lesson.name);
            // Mehrere Angebote zur selben Zeit: am häufigsten ist die Fahrstunde.
            if (lesson.slug === "fahrstunde") block.href = href;
            free.set(key, block);
          };
          for (const rule of rules) {
            // Weitere Kurstage gehören zum Kurs, der entsprechend früher beginnt.
            for (const next of [
              { offset: 0, start: rule.startTime, end: rule.endTime },
              ...sessionDays(rule),
            ]) {
              const first = addDays(day, -next.offset);
              if (!ruleAppliesOn(rule, first, zurichWeekday(first))) continue;
              // Ein ausgefallener Termin einer Kursserie ist nicht frei.
              const skipped = exceptions.some(
                (entry) =>
                  entry.cancelledSession &&
                  entry.day === first &&
                  entry.staffId === rule.staffId &&
                  entry.lessonTypeId === rule.lessonTypeId &&
                  entry.startTime.slice(0, 5) === rule.startTime.slice(0, 5),
              );
              if (skipped) continue;
              addFree(
                rule.staffId,
                next,
                {
                  id: rule.lessonTypeId,
                  slug: rule.lessonSlug,
                  name: rule.lessonName,
                  capacity: rule.lessonCapacity,
                },
                { day: first, time: rule.startTime },
              );
            }
          }
          for (const entry of exceptions) {
            if (!entry.available) continue;
            const part = [
              { offset: 0, start: entry.startTime, end: entry.endTime },
              ...sessionDays(entry),
            ].find((next) => addDays(entry.day, next.offset) === day);
            if (!part) continue;
            // Kurstermin oder Zusatzzeit für ein bestimmtes Angebot: nur,
            // wenn die Person es anbietet und es aktiv ist.
            if (
              entry.lessonTypeId &&
              (!entry.lessonActive || !assigned.has(`${entry.staffId}|${entry.lessonTypeId}`))
            ) {
              continue;
            }
            addFree(
              entry.staffId,
              part,
              {
                id: entry.lessonTypeId,
                slug: entry.lessonSlug,
                name: entry.lessonName ?? "alle Angebote",
                capacity: entry.lessonCapacity ?? 1,
              },
              { day: entry.day, time: entry.startTime },
            );
          }

          const dayEntries = shown.filter((entry) => zurichDay(entry.startsAt) === day);
          const cancelled = dayEntries
            .filter((entry) => entry.status === "abgesagt")
            .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());

          const grouped = groupCourses(dayEntries.filter((entry) => entry.status !== "abgesagt"));
          const items: Item[] = [
            ...[...free.values()].map(
              (block): Item => ({ kind: "frei", start: minutesSinceMidnight(block.from), block }),
            ),
            ...exceptions
              // Ein ausgefallener Kurstermin ist keine Abwesenheit der Person.
              .filter((entry) => entry.day === day && !entry.available && !entry.cancelledSession)
              .map(
                (absence): Item => ({
                  kind: "abwesend",
                  start: minutesSinceMidnight(absence.startTime.slice(0, 5)),
                  absence,
                }),
              ),
            ...grouped.singles.map(
              (entry): Item => ({
                kind: "termin",
                start: minutesSinceMidnight(zurichTime(entry.startsAt)),
                entry,
              }),
            ),
            ...grouped.courses.map(
              ({ key, entries: participants }): Item => ({
                kind: "kurs",
                start: minutesSinceMidnight(zurichTime(participants[0].startsAt)),
                key,
                entry: participants[0],
                course: courseData(participants, viewer, histories, waiting),
              }),
            ),
          ].sort((a, b) => a.start - b.start || order(a) - order(b));

          // Wartelisten ohne Kurskarte (sonst stehen sie dort).
          const onCards = new Set(
            items.flatMap((item) => (item.kind === "kurs" ? item.course.people.waiting.map((entry) => entry.id) : [])),
          );
          const dayWaiting = waiting.filter(
            (entry) => zurichDay(entry.startsAt) === day && !onCards.has(entry.id),
          );
          const empty = items.length === 0 && cancelled.length === 0 && dayWaiting.length === 0;

          return (
            <section
              key={day}
              aria-label={`${weekdayName(weekday)}, ${Number(day.slice(8))}.${Number(day.slice(5, 7))}.`}
              className={`rounded-[var(--radius-surface)] border p-2.5 md:min-h-56 [&_p]:hyphens-manual ${
                isToday ? "bg-paper border-signal/40" : "bg-concrete border-deep/10"
              }`}
            >
              <h2 className={`text-base font-bold flex items-baseline gap-1.5 ${isToday ? "text-signal-ink" : ""}`}>
                {isToday && <span className="w-1.5 h-1.5 rounded-full bg-signal" aria-hidden="true" />}
                {weekdayName(weekday, true)}
                <span className="nums font-normal text-slate">
                  {Number(day.slice(8))}.{Number(day.slice(5, 7))}.
                </span>
              </h2>

              {empty && <p className="text-fine text-slate mt-3">Nichts eingetragen</p>}

              <ul className="mt-3 space-y-2">
                {items.map((item) => {
                  if (item.kind === "frei") {
                    const { block } = item;
                    const content = (
                      <>
                        <p className="tabular-nums text-fine font-bold text-deep/80">
                          {block.from}–{block.to}
                        </p>
                        <p className="text-fine leading-snug mt-0.5">
                          Verfügbar für {block.lessons.map(shortLesson).join(", ")}
                        </p>
                        {showPerson && (
                          <p className="text-fine leading-snug font-semibold text-deep/80 mt-0.5">
                            {firstName(nameOf.get(block.staffId))}
                          </p>
                        )}
                      </>
                    );
                    const linked = manages && day >= today;
                    return (
                      <li
                        key={`frei-${block.staffId}-${block.from}-${block.to}`}
                        className={`cal-free rounded-[var(--radius-control)] ${linked ? "hover:border-deep/60 transition-colors" : "px-2.5 py-2"}`}
                      >
                        {linked ? (
                          <Link href={block.href} className="block px-2.5 py-2 rounded-[inherit]">
                            {content}
                            <span className="text-fine font-semibold text-signal-ink block mt-0.5">Eintragen</span>
                          </Link>
                        ) : (
                          content
                        )}
                      </li>
                    );
                  }

                  if (item.kind === "abwesend") {
                    const { absence } = item;
                    return (
                      <li
                        key={`abwesend-${absence.id}`}
                        className="cal-absent rounded-[var(--radius-control)] px-2.5 py-2"
                      >
                        <p className="tabular-nums text-fine font-bold">
                          {formatTimeSpan(absence.startTime, absence.endTime)}
                        </p>
                        <p className="text-fine leading-snug mt-0.5">
                          Abwesend{absence.note ? ` · ${absence.note}` : ""}
                        </p>
                        {showPerson && (
                          <p className="text-fine leading-snug font-semibold mt-0.5">
                            {firstName(nameOf.get(absence.staffId))}
                          </p>
                        )}
                        {mayEditAvailability && (
                          <DeleteExceptionButton id={absence.id} person={absence.staffId} />
                        )}
                      </li>
                    );
                  }

                  if (item.kind === "kurs") {
                    const { entry, course } = item;
                    return (
                      <li key={item.key} className="cal-booking rounded-[var(--radius-control)] pl-2.5 pr-1 py-2">
                        <div className="flex items-start justify-between gap-1">
                          <p className="tabular-nums text-fine font-bold pt-1.5 whitespace-nowrap">
                            {zurichTime(entry.startsAt)}–{zurichTime(entry.endsAt)}
                          </p>
                          {course.menu && <CourseMenu data={course.menu} />}
                        </div>
                        <p className="text-[0.85rem] font-semibold leading-snug nums">{course.title}</p>
                        {entry.part && <p className="text-fine text-slate leading-snug">{entry.part}. Kurstag</p>}
                        {course.waitingLabel && (
                          <p className="text-fine text-slate leading-snug">{course.waitingLabel}</p>
                        )}
                        {showPerson && entry.staffName && (
                          <p className="text-fine text-slate leading-snug">bei {firstName(entry.staffName)}</p>
                        )}
                        <CoursePeople data={course.people} />
                      </li>
                    );
                  }

                  const { entry } = item;
                  const pending = entry.status === "angefragt";
                  return (
                    <li
                      key={entry.id}
                      className={`cal-booking rounded-[var(--radius-control)] pl-2.5 pr-1 py-2 ${
                        pending ? "cal-booking-pending" : ""
                      }`}
                    >
                      {/* Zeit und Menü in einer Zeile: vorher hielt das Menü
                          rechts einen breiten Streifen frei, und Namen brachen
                          in der schmalen Spalte mitten im Wort um. */}
                      <div className="flex items-start justify-between gap-1">
                        <p className="tabular-nums text-fine font-bold pt-1.5 whitespace-nowrap">
                          {zurichTime(entry.startsAt)}–{zurichTime(entry.endsAt)}
                        </p>
                        <BookingMenu data={bookingMenuData(entry, viewer)} />
                      </div>
                      {pending && (
                        <p
                          className="text-fine font-semibold text-amber-ink"
                          title="Online gebucht, der Link in der Mail ist noch nicht angeklickt. Ohne Bestätigung wird der Platz nach einer Stunde wieder frei."
                        >
                          Unbestätigt
                        </p>
                      )}
                      {entry.noShowAt && (
                        <p className="text-fine font-semibold text-danger">Nicht erschienen</p>
                      )}
                      {entry.reviewRequestedAt && (
                        <p className="text-fine text-slate">Um Bewertung gebeten</p>
                      )}
                      <p className="text-[0.85rem] font-semibold leading-snug pr-1.5">
                        {entry.customerName ?? "Angaben gelöscht"}
                      </p>
                      <HistoryLine history={histories.get(entry.id)} />
                      <p className="text-fine text-slate leading-snug pr-1.5">
                        {entry.lessonName && shortLesson(entry.lessonName)}
                      </p>
                      {showPerson && entry.staffName && (
                        <p className="text-fine text-slate leading-snug pr-1.5">bei {firstName(entry.staffName)}</p>
                      )}
                      {entry.customerPhone && (
                        <a
                          href={telHref(entry.customerPhone)}
                          className="tabular-nums text-fine text-signal-ink font-semibold block mt-1 break-normal pr-1.5"
                        >
                          {entry.customerPhone}
                        </a>
                      )}
                      {entry.customerNote && (
                        <p className="text-fine text-slate mt-1 pr-1.5">{entry.customerNote}</p>
                      )}
                    </li>
                  );
                })}
              </ul>

              {dayWaiting.length > 0 && (
                <details className="mt-3 pt-2 border-t border-deep/10 text-fine">
                  <summary className="cursor-pointer font-semibold">
                    Warteliste ({dayWaiting.length})
                  </summary>
                  <ul className="mt-1.5 space-y-1.5">
                    {dayWaiting.map((entry) => (
                      <li key={entry.id} className="leading-snug">
                        <span className="nums">{zurichTime(entry.startsAt)}</span> {entry.name}
                        <span className="block text-slate">
                          {shortLesson(entry.lessonName)}
                          {entry.notifiedAt ? ", über freien Platz informiert" : ""}
                        </span>
                        <a
                          href={telHref(entry.phone)}
                          className="tabular-nums text-signal-ink font-semibold break-normal"
                        >
                          {entry.phone}
                        </a>
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              {cancelled.length > 0 && (
                <ul className="mt-3 pt-2 border-t border-deep/10 space-y-0.5">
                  {cancelled.map((entry) => (
                    <li
                      key={entry.id}
                      className="text-fine text-slate/80 leading-snug"
                      title={[entry.lessonName, entry.customerPhone].filter(Boolean).join(" · ")}
                    >
                      <span className="line-through">
                        <span className="nums">{zurichTime(entry.startsAt)}</span>{" "}
                        {entry.customerName ?? "Angaben gelöscht"}
                      </span>{" "}
                      <span className="whitespace-nowrap">
                        {entry.cancelledBy === "fahrschule" ? "von uns abgesagt" : "abgesagt"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
      </div>
    </div>
  );
}

/** Vorname genügt im kleinen Team und passt in die Spalte. */
function firstName(name: string | null | undefined): string {
  return name?.trim().split(/\s+/)[0] || "Unbekannt";
}

/**
 * "Erster Termin" / "4. Termin" und Warnungen wie "1× nicht erschienen" —
 * damit man beim Blick in den Kalender weiss, mit wem man es zu tun hat.
 */
function HistoryLine({ history }: { history: CustomerHistory | undefined }) {
  const { label, warnings } = describeHistory(history);
  if (!label && warnings.length === 0) return null;
  return (
    <>
      {label && <p className="text-fine text-slate leading-snug pr-1.5">{label}</p>}
      {warnings.map((warning) => (
        <p key={warning} className="text-fine font-semibold text-danger leading-snug pr-1.5">
          {warning}
        </p>
      ))}
    </>
  );
}

/** Bei gleicher Startzeit: erst die freie Zeit, dann Abwesenheit, dann der Termin darin. */
function order(item: Item): number {
  return item.kind === "frei" ? 0 : item.kind === "abwesend" ? 1 : 2;
}

function Legend({ manages }: { manages: boolean }) {
  return (
    <ul className="flex flex-wrap gap-x-5 gap-y-2 text-fine text-slate" aria-label="Legende">
      <li>
        <span className="cal-swatch cal-free mr-1.5" aria-hidden="true" />
        Verfügbar{manages ? " – antippen zum Eintragen" : " – hier kann gebucht werden"}
      </li>
      <li>
        <span className="cal-swatch cal-booking mr-1.5" aria-hidden="true" />
        Gebuchter Termin
      </li>
      <li>
        <span className="cal-swatch cal-booking cal-booking-pending mr-1.5" aria-hidden="true" />
        Unbestätigt
      </li>
      <li>
        <span className="cal-swatch cal-absent mr-1.5" aria-hidden="true" />
        Abwesend
      </li>
      <li>
        <span className="line-through">Durchgestrichen</span> = abgesagt
      </li>
    </ul>
  );
}
