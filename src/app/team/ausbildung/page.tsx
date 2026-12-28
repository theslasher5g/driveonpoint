import type { Metadata } from "next";
import Link from "next/link";
import { requirePermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { customersWithoutCard, listStudents, type WithoutCard } from "@/lib/students";
import { masteredCount, TRAINING_ITEMS } from "@/lib/training-plan";
import { formatDate, formatDayShort, zurichDay, zurichTime } from "@/lib/time";
import { createMissingAction } from "./actions";
import { StudentList, type StudentItem } from "./student-list";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Ausbildungskarten" };

export default async function AusbildungPage() {
  const user = await requirePermission("kalender.ansehen");
  const seesEveryone = can(user.role, "verfuegbarkeit.alle");
  // Nacheinander: beide ordnen zuerst neue Termine den Karten zu.
  const missing = await customersWithoutCard(user);
  const tonight = missing.filter((person) => person.next === "nachts");
  const open = missing.filter((person) => person.next !== "nachts");
  const students = await listStudents(user);

  const toItem = (student: (typeof students)[number]): StudentItem => ({
    id: student.id,
    name: student.name,
    phone: student.phone,
    staffName: seesEveryone ? student.staffName : null,
    lessons: student.lessons,
    mastered: masteredCount(student.progress),
    last: student.lastDay ? formatDate(student.lastDay) : null,
    next: student.nextAt ? `${formatDayShort(zurichDay(student.nextAt))}, ${zurichTime(student.nextAt)}` : null,
    done: student.done,
  });

  return (
    <section className="shell py-10 md:py-14">
      <div className="lane max-w-4xl">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <h1 className="text-title">Ausbildungskarten</h1>
          <Link href="/team/ausbildung/neu" className="btn btn-primary py-2.5 px-4">
            Neue Karte
          </Link>
        </div>
        <p className="text-slate mt-2 max-w-[62ch]">
          Lektionen, Ausbildungsstand und Prüfungen {seesEveryone ? "aller" : "deiner"} Fahrschülerinnen und
          Fahrschüler. Karten entstehen in der Nacht nach der ersten Fahrstunde, weitere Stunden aus dem
          Kalender kommen von selbst dazu.
        </p>

        {open.length > 0 && (
          <div className="notice notice-warn mt-8">
            <p>
              {open.length === 1
                ? "Eine Person hatte schon Unterricht, braucht für die Karte aber deine Entscheidung."
                : `${open.length} Personen hatten schon Unterricht, brauchen für die Karte aber deine Entscheidung.`}
            </p>
            <MissingList people={open} />
          </div>
        )}

        {tonight.length > 0 && (
          <div className="notice mt-8">
            <p>
              {tonight.length === 1 ? "Diese Karte entsteht" : `Diese ${tonight.length} Karten entstehen`} in der Nacht
              von selbst. Willst du schon jetzt etwas eintragen, leg sie gleich an.
            </p>
            <MissingList people={tonight} />
          </div>
        )}

        <StudentList students={students.map(toItem)} total={TRAINING_ITEMS.length} />
      </div>
    </section>
  );
}

const REASON = {
  nachts: null,
  aehnlich: "Name, Nummer oder Mailadresse kommt schon bei jemand anderem vor. Ist es dieselbe Person?",
  geloescht: "Die Karte wurde gelöscht und kommt nicht von selbst zurück.",
  kontakt: "Nummer und Mailadresse fehlen. Ohne sie erkennen wir spätere Termine nicht.",
} as const;

function MissingList({ people }: { people: WithoutCard[] }) {
  return (
    <ul className="mt-3 divide-y divide-rule font-normal">
      {people.map((person) => (
        <li key={person.bookingId} className="py-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="min-w-0 max-w-[52ch]">
            <p className="font-semibold">{person.name}</p>
            <p className="nums text-fine text-slate">
              {person.lessons === 1 ? "1 Lektion" : `${person.lessons} Lektionen`}
              {person.next !== "nachts" && `, Angaben werden am ${formatDate(person.purgeDay)} gelöscht`}
            </p>
            {REASON[person.next] && <p className="text-fine">{REASON[person.next]}</p>}
          </div>
          {person.next === "aehnlich" || person.next === "kontakt" ? (
            // Dort lässt sich der Termin auch einer bestehenden Karte zuordnen.
            <Link href={`/team/ausbildung/neu?termin=${person.bookingId}`} className="btn btn-outline py-2 px-3.5 text-fine">
              {person.next === "aehnlich" ? "Prüfen" : "Karte anlegen"}
            </Link>
          ) : (
            <form action={createMissingAction}>
              <input type="hidden" name="termin" value={person.bookingId} />
              <button type="submit" className="btn btn-outline py-2 px-3.5 text-fine">
                Karte anlegen
              </button>
            </form>
          )}
        </li>
      ))}
    </ul>
  );
}
