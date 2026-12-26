import type { Metadata } from "next";
import Link from "next/link";
import { and, asc, desc, eq } from "drizzle-orm";
import { requirePermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { findSlots, horizonDays, listLessonTypes } from "@/lib/booking";
import { db } from "@/lib/db";
import { auditLog, staff, staffLessonTypes } from "@/lib/db/schema";
import { formatDayLong, isCalendarDay, todayInZurich, weekdayName, zurichWeekday } from "@/lib/time";
import { CourseDays, FurtherDays } from "@/components/course-days";
import { ManualBookingForm } from "@/components/manual-booking-form";
import { OfferingPicker } from "@/components/offering-picker";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Termin erfassen" };

type Params = Promise<{ angebot?: string; person?: string; tag?: string; zeit?: string }>;

export default async function ErfassenPage({ searchParams }: { searchParams: Params }) {
  const user = await requirePermission("kalender.verwalten");
  const params = await searchParams;
  const seesEveryone = can(user.role, "verfuegbarkeit.alle");

  const [types, team] = await Promise.all([
    listLessonTypes(),
    seesEveryone
      ? db
          .select({ id: staff.id, name: staff.name })
          .from(staff)
          .where(eq(staff.active, true))
          .orderBy(asc(staff.name))
      : Promise.resolve([{ id: user.id, name: user.name }]),
  ]);

  const day = params.tag && isCalendarDay(params.tag) && params.tag >= todayInZurich() ? params.tag : undefined;

  const assigned = await db
    .select({ staffId: staffLessonTypes.staffId, id: staffLessonTypes.lessonTypeId })
    .from(staffLessonTypes);
  const teaches = (id: string) => assigned.some((row) => row.staffId === id);

  // Ohne Auswahl: die Person, für die zuletzt erfasst wurde, sonst man selbst.
  // Am Telefon ist es meistens wieder dieselbe.
  const known = new Set(team.map((entry) => entry.id));
  const pickPerson = async () => {
    if (!seesEveryone) return user.id;
    if (params.person && known.has(params.person)) return params.person;
    const [last] = await db
      .select({ detail: auditLog.detail })
      .from(auditLog)
      .where(and(eq(auditLog.actorId, user.id), eq(auditLog.action, "buchung.manuell-erstellt")))
      .orderBy(desc(auditLog.occurredAt))
      .limit(1);
    const lastPerson = String(last?.detail?.fuer ?? "");
    return (
      [lastPerson, user.id].find((id) => known.has(id) && teaches(id)) ??
      team.find((entry) => teaches(entry.id))?.id ??
      user.id
    );
  };
  const person = await pickPerson();

  // Nur Angebote zeigen, die diese Person tatsächlich unterrichtet — sonst
  // liesse sich hier ein Termin erfassen, für den es gar keine Verfügbarkeit
  // geben kann.
  const offerable = types.filter((entry) => assigned.some((row) => row.staffId === person && row.id === entry.id));
  const lessonType =
    offerable.find((entry) => entry.slug === params.angebot) ??
    offerable.find((entry) => entry.slug === "fahrstunde") ??
    offerable[0];

  const find = (from: string, days: number) =>
    lessonType
      ? findSlots({
          lessonType,
          fromDay: from,
          days,
          staffId: person,
          ignoreLeadTime: true,
          // Kurse stehen bis ein Jahr voraus im Kalender, darum die nächsten
          // paar statt eines festen Zeitraums.
          ...(lessonType.capacity > 1 ? { enough: 8 } : {}),
        })
      : Promise.resolve([]);

  const onDay = day ? await find(day, 1) : [];
  const chosenSlot = onDay.find((entry) => entry.time === params.zeit);
  // Ist an dem angetippten Tag nichts frei, hilft die ganze Liste weiter.
  const showDay = onDay.length > 0;
  const slots =
    chosenSlot || !lessonType
      ? []
      : showDay
        ? onDay
        : await find(todayInZurich(), horizonDays(lessonType));
  const allHref = lessonType ? `/team/kalender/erfassen?angebot=${lessonType.slug}&person=${person}` : "";

  return (
    <section className="shell py-10 md:py-14">
      <div className="lane max-w-2xl">
        <h1 className="text-title">Termin erfassen</h1>
        <p className="text-slate mt-2 max-w-[58ch]">
          Für Anrufe und Laufkundschaft. Der Termin entsteht genau wie eine Online-Buchung — mit
          derselben Prüfung auf freie Zeiten und ohne doppelte Vergabe.
        </p>

        {lessonType && (
          <OfferingPicker
            offerings={offerable.map(({ slug, name }) => ({ slug, name }))}
            angebot={lessonType.slug}
            team={seesEveryone ? team : []}
            person={person}
            day={day}
          />
        )}

        {!lessonType && (
          <p className="notice notice-warn mt-8 max-w-[60ch]">
            {seesEveryone && team.length > 1 ? "Für diese Person" : "Für dich"} ist noch kein Angebot
            freigeschaltet. Das geht unter „Mitarbeitende“.
          </p>
        )}

        {lessonType && !chosenSlot && (
          <div className="mt-10">
            <h2 className="text-section mb-4">
              {showDay ? "Frei an diesem Tag" : "Freie Termine"}
            </h2>
            {day && !showDay && (
              <p className="notice notice-quiet mb-4">
                Am {formatDayLong(day)} ist nichts frei. Hier sind die übrigen Zeiten.
              </p>
            )}

            {slots.length === 0 ? (
              <p className="text-slate max-w-[52ch]">
                {lessonType.capacity > 1
                  ? "Kein Kurstermin mit freien Plätzen."
                  : "Für die nächsten vier Wochen ist nichts frei."}{" "}
                Prüfe die Verfügbarkeit oder wähle ein anderes Angebot.
              </p>
            ) : (
              <SlotPicker slots={slots} angebot={lessonType.slug} person={person} />
            )}
            {showDay && (
              <Link
                href={allHref}
                className="inline-block text-fine font-bold text-signal-ink underline underline-offset-4 mt-4"
              >
                Alle freien Termine zeigen
              </Link>
            )}
          </div>
        )}

        {lessonType && chosenSlot && (
          <div className="mt-10">
            <div className="surface bg-paper p-5 mb-8">
              <p className="font-bold text-lg">{lessonType.name}</p>
              {lessonType.capacity > 1 ? (
                <CourseDays parts={chosenSlot.parts} />
              ) : (
                <p className="nums text-slate">
                  {formatDayLong(chosenSlot.day)}, {chosenSlot.time} Uhr · {lessonType.durationMinutes} Minuten
                </p>
              )}
              <Link
                href={`${allHref}&tag=${chosenSlot.day}`}
                className="inline-block text-fine font-bold text-signal-ink underline underline-offset-4 mt-3"
              >
                Anderen Termin wählen
              </Link>
            </div>

            <ManualBookingForm
              angebot={lessonType.slug}
              person={person}
              day={chosenSlot.day}
              time={chosenSlot.time}
              pickup={lessonType.capacity <= 1}
              repeatable={lessonType.slug === "fahrstunde"}
              weekdayLabel={weekdayName(zurichWeekday(chosenSlot.day))}
            />
          </div>
        )}
      </div>
    </section>
  );
}

function SlotPicker({
  slots,
  angebot,
  person,
}: {
  slots: Awaited<ReturnType<typeof findSlots>>;
  angebot: string;
  person: string;
}) {
  const byDay = new Map<string, typeof slots>();
  for (const slot of slots) {
    const list = byDay.get(slot.day) ?? [];
    list.push(slot);
    byDay.set(slot.day, list);
  }

  return (
    <div className="border-t border-deep/15">
      {[...byDay.entries()].map(([day, entries]) => (
        <div key={day} className="border-b border-deep/15 py-4 grid gap-3 sm:grid-cols-[15rem_1fr]">
          <h3 className="text-base font-bold pt-1.5 hyphens-none">{formatDayLong(day)}</h3>
          <ul className="flex flex-wrap gap-2">
            {entries.map((slot) => (
              <li key={slot.time}>
                <Link
                  href={`/team/kalender/erfassen?angebot=${angebot}&person=${person}&tag=${slot.day}&zeit=${slot.time}`}
                  className="nums block rounded-[var(--radius-control)] bg-paper border border-deep/20 px-3.5 py-2 font-bold hover:bg-signal hover:text-deep hover:border-signal transition-colors"
                >
                  {slot.time}
                  <FurtherDays parts={slot.parts} />
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
