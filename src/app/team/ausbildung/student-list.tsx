"use client";

import Link from "next/link";
import { useState } from "react";

export type StudentItem = {
  id: string;
  name: string;
  phone: string | null;
  staffName: string | null;
  lessons: number;
  mastered: number;
  last: string | null;
  next: string | null;
  done: boolean;
};

/** Filtert im Browser: der gesuchte Name steht so in keiner Adresse und keinem Protokoll. */
export function StudentList({ students, total }: { students: StudentItem[]; total: number }) {
  const [query, setQuery] = useState("");
  if (students.length === 0) {
    return (
      <div className="surface bg-paper px-5 py-8 text-center mt-8">
        <p className="font-bold">Noch keine Karten.</p>
        <p className="text-slate text-fine mt-1">
          Nach der ersten Fahrstunde kannst du hier oder direkt am Termin eine Karte anlegen.
        </p>
      </div>
    );
  }

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const digits = query.replace(/\D/g, "").replace(/^0+/, "");
  const found = students.filter(
    (student) =>
      words.every((word) => student.name.toLowerCase().includes(word)) ||
      (digits.length >= 3 && (student.phone ?? "").replace(/\D/g, "").includes(digits)),
  );
  const active = found.filter((student) => !student.done);
  const done = found.filter((student) => student.done);

  return (
    <div className="mt-8">
      {students.length > 8 && (
        <div className="max-w-sm mb-6">
          <label className="field-label" htmlFor="filter">
            Name oder Telefonnummer
          </label>
          <input
            id="filter"
            type="search"
            className="field"
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      )}
      <Group title="In Ausbildung" students={active} total={total} />
      <Group title="Prüfung bestanden" students={done} total={total} />
      <p aria-live="polite" className="text-slate">
        {found.length === 0 && "Keine Karte passt dazu."}
      </p>
    </div>
  );
}

function Group({ title, students, total }: { title: string; students: StudentItem[]; total: number }) {
  if (students.length === 0) return null;
  return (
    <section className="mb-8">
      <h2 className="text-section mb-3">{title}</h2>
      <ul className="surface bg-paper divide-y divide-rule">
        {students.map((student) => (
          <li key={student.id}>
            <Link
              href={`/team/ausbildung/${student.id}`}
              className="px-5 py-3.5 grid gap-x-6 gap-y-1 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center hover:bg-concrete/60 transition-colors"
            >
              <span className="min-w-0">
                <span className="font-semibold block leading-snug">{student.name}</span>
                <span className="nums text-fine text-slate block">
                  {student.lessons === 1 ? "1 Fahrstunde" : `${student.lessons} Fahrstunden`}
                  {student.last && `, letzte am ${student.last}`}
                  {student.staffName && `, bei ${student.staffName}`}
                </span>
                {student.next && <span className="nums text-fine block">Nächste: {student.next} Uhr</span>}
              </span>
              <span className="nums text-fine text-slate">
                {student.mastered} von {total} selbständig
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
