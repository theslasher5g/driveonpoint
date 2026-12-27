import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePermission } from "@/lib/auth/guard";
import { EXAM_LABEL, readCard, totals } from "@/lib/students";
import { site } from "@/lib/site";
import { formatDuration, LEVELS, TRAINING_PLAN } from "@/lib/training-plan";
import { formatDate, todayInZurich } from "@/lib/time";
import { PrintButton } from "@/components/print-button";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Ausbildungskarte drucken" };

/** Die Karte auf Papier oder als PDF, etwa für eine Kontrolle durch den Kanton. */
export default async function DruckenPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePermission("kalender.ansehen");
  const { id } = await params;
  const card = await readCard(user, id);
  if (!card) notFound();

  const practice = totals(card.lessons, "praxis");
  const theory = totals(card.lessons, "theorie");
  // Älteste zuoberst, wie auf Papier. Nur was stattgefunden hat.
  const given = card.lessons.filter((lesson) => lesson.given).reverse();
  const cell = "border border-deep/40 px-2 py-1 text-left align-top";

  return (
    <section className="shell py-10 md:py-14 print:p-0">
      <div className="lane max-w-3xl">
        <div className="flex flex-wrap items-center gap-5 mb-8 print:hidden">
          <PrintButton />
          <Link href={`/team/ausbildung/${card.id}`} className="text-fine font-semibold underline underline-offset-4">
            Zurück zur Karte
          </Link>
        </div>

        <div className="bg-paper p-6 md:p-10 text-fine print:p-0">
          <div className="flex flex-wrap justify-between gap-x-8 gap-y-2 border-b-2 border-deep pb-3">
            <h1 className="text-section">Ausbildungskarte</h1>
            <p className="text-right">
              {site.claim} {site.name}
              <br />
              {site.contact.street}, {site.contact.zip} {site.contact.city}
            </p>
          </div>

          <dl className="grid grid-cols-2 gap-x-8 gap-y-2 mt-4">
            <Fact label="Name" value={card.name} />
            <Fact label="Kategorie" value="B" />
            <Fact label="Telefon" value={card.phone} />
            <Fact label="Mail" value={card.email} />
            <Fact label="Zuständig" value={card.staffName} />
            <Fact label="Stand" value={formatDate(todayInZurich())} />
          </dl>

          <h2 className="font-bold text-base mt-6 mb-2">Erteilte Lektionen</h2>
          {given.length === 0 ? (
            <p>Keine.</p>
          ) : (
            <table className="nums w-full border-collapse">
              <thead>
                <tr>
                  {["Datum", "Zeit", "Dauer", "Art", "Erteilt von"].map((head) => (
                    <th key={head} scope="col" className={`${cell} font-bold`}>
                      {head}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {given.map((lesson) => (
                  <tr key={lesson.key} className="break-inside-avoid">
                    <td className={cell}>{formatDate(lesson.day)}</td>
                    <td className={`${cell} whitespace-nowrap`}>
                      {lesson.time}–{lesson.endTime}
                    </td>
                    <td className={`${cell} whitespace-nowrap`}>{lesson.minutes} Min.</td>
                    <td className={cell}>
                      {lesson.kind === "praxis" ? "Praxis" : "Theorie"} ({lesson.label})
                    </td>
                    <td className={cell}>{lesson.staffName}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="mt-2 font-semibold">
            Total Praxis: {formatDuration(practice.minutes)}, Theorie: {formatDuration(theory.minutes)}
          </p>

          <h2 className="font-bold text-base mt-6 mb-2">Führerprüfungen</h2>
          {card.exams.length === 0 ? (
            <p>Keine abgelegt.</p>
          ) : (
            <ul>
              {[...card.exams].reverse().map((exam) => (
                <li key={exam.id} className="nums">
                  {formatDate(exam.day)}: {EXAM_LABEL[exam.kind]} {exam.passed ? "bestanden" : "nicht bestanden"}
                </li>
              ))}
            </ul>
          )}

          <h2 className="font-bold text-base mt-6 mb-2">Ausbildungsstand</h2>
          <div className="grid gap-4 sm:grid-cols-2 print:grid-cols-2">
            {TRAINING_PLAN.map((stage) => (
              <table key={stage.title} className="w-full border-collapse break-inside-avoid self-start">
                <caption className="text-left font-bold pb-1">{stage.title}</caption>
                <tbody>
                  {stage.items.map((item) => {
                    const entry = card.progress[item.key];
                    return (
                      <tr key={item.key}>
                        <th scope="row" className={`${cell} font-normal`}>
                          {item.label}
                        </th>
                        <td className={`${cell} w-[8.5rem]`}>
                          {LEVELS.find((level) => level.value === entry?.level)?.label ?? "–"}
                          {entry?.day && <span className="nums block whitespace-nowrap">{formatDate(entry.day)}</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

function Fact({ label, value }: { label: string; value: string | null }) {
  return (
    <div>
      <dt className="text-slate">{label}</dt>
      <dd className="font-semibold break-words">{value ?? "–"}</dd>
    </div>
  );
}
