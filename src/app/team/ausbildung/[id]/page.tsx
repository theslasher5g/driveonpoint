import type { Metadata } from "next";
import Link from "next/link";
import { asc, eq } from "drizzle-orm";
import { requirePermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { db } from "@/lib/db";
import { staff } from "@/lib/db/schema";
import { telHref } from "@/lib/phone";
import { EXAM_LABEL, lessonWhen, readCard, totals, type CardLesson } from "@/lib/students";
import { formatDuration } from "@/lib/training-plan";
import { formatDate, todayInZurich } from "@/lib/time";
import {
  DeleteCardButton,
  DeleteEntryButton,
  DetailsForm,
  ExamForm,
  LessonForm,
  NoteForm,
  ProgressBoard,
  UnlinkButton,
} from "../card-forms";

export const dynamic = "force-dynamic";

// Ohne Namen: der Titel steht im Verlauf des Browsers.
export const metadata: Metadata = { title: "Ausbildungskarte" };

export default async function KartePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePermission("kalender.ansehen");
  const { id } = await params;
  const card = await readCard(user, id);
  if (!card) {
    return (
      <section className="shell py-10 md:py-14">
        <div className="lane max-w-2xl">
          <p className="notice notice-error">Diese Karte gibt es nicht, oder sie gehört nicht zu dir.</p>
          <BackLink />
        </div>
      </section>
    );
  }

  const assigns = can(user.role, "verfuegbarkeit.alle");
  const team = assigns
    ? await db
        .select({ id: staff.id, name: staff.name })
        .from(staff)
        .where(eq(staff.active, true))
        .orderBy(asc(staff.name))
    : [];
  const today = todayInZurich();
  const practice = totals(card.lessons, "praxis");
  const theory = totals(card.lessons, "theorie");
  const given = card.lessons.filter((lesson) => lesson.given);
  // Die nächste zuoberst.
  const planned = card.lessons.filter((lesson) => !lesson.given).reverse();

  return (
    <section className="shell py-10 md:py-14">
      <div className="lane max-w-4xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-title break-words">{card.name}</h1>
            <p className="text-slate mt-2">
              {practice.count === 1 ? "1 Fahrstunde" : `${practice.count} Fahrstunden`}
              {practice.minutes > 0 && ` (${formatDuration(practice.minutes)})`}
              {theory.minutes > 0 && `, Theorie ${formatDuration(theory.minutes)}`}
              {card.staffName && `. Zuständig: ${card.staffName}`}
            </p>
            <p className="text-fine mt-1 flex flex-wrap gap-x-5">
              {card.phone && (
                <a href={telHref(card.phone)} className="nums font-semibold text-signal-ink">
                  {card.phone}
                </a>
              )}
              {card.email && (
                <a href={`mailto:${card.email}`} className="text-slate break-all">
                  {card.email}
                </a>
              )}
            </p>
          </div>
          <Link href={`/team/ausbildung/${card.id}/drucken`} className="btn btn-outline py-2.5 px-4">
            Drucken
          </Link>
        </div>

        {/* Am Handy ist die Checkliste lang; so ist man mit einem Tipp bei den Lektionen. */}
        <nav aria-label="Auf dieser Karte" className="flex flex-wrap gap-x-5 gap-y-1 mt-5 text-fine font-semibold">
          {[
            ["#stand", "Ausbildungsstand"],
            ["#lektionen", "Lektionen"],
            ["#pruefungen", "Prüfungen"],
          ].map(([href, label]) => (
            <a key={href} href={href} className="underline underline-offset-4">
              {label}
            </a>
          ))}
        </nav>

        <div className="mt-8">
          <NoteForm cardId={card.id} note={card.note ?? ""} />
        </div>

        <h2 id="stand" className="text-section mt-12 mb-2 scroll-mt-24">Ausbildungsstand</h2>
        <p className="text-slate text-fine mb-4">
          Tippe an, wie weit ihr seid. Es wird sofort gespeichert, nochmals tippen nimmt den Eintrag zurück.
        </p>
        <ProgressBoard cardId={card.id} initial={card.progress} />

        <h2 id="lektionen" className="text-section mt-12 mb-4 scroll-mt-24">Lektionen</h2>
        {planned.length > 0 && (
          <>
            <h3 className="font-bold mb-2">Geplant</h3>
            <Lessons cardId={card.id} lessons={planned} />
          </>
        )}
        {given.length > 0 ? (
          <>
            {planned.length > 0 && <h3 className="font-bold mt-6 mb-2">Erteilt</h3>}
            <Lessons cardId={card.id} lessons={given} />
          </>
        ) : (
          <p className="text-slate">Noch keine Lektion erteilt.</p>
        )}
        <details className="mt-5">
          <summary className="cursor-pointer font-semibold">Lektion nachtragen</summary>
          <p className="text-slate text-fine mt-3 max-w-[60ch]">
            Für alles, was nicht im Kalender stand, zum Beispiel frühere Fahrstunden oder Theorie.
          </p>
          <LessonForm
            cardId={card.id}
            today={today}
            team={team}
            teacherId={team.some((person) => person.id === card.staffId) ? card.staffId! : user.id}
          />
        </details>

        <h2 id="pruefungen" className="text-section mt-12 mb-4 scroll-mt-24">Prüfungen</h2>
        {card.exams.length > 0 ? (
          <ul className="surface bg-paper divide-y divide-rule">
            {card.exams.map((exam) => (
              <li key={exam.id} className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-x-6 gap-y-1">
                <p>
                  <span className="font-semibold">{EXAM_LABEL[exam.kind]}</span>{" "}
                  <span className={exam.passed ? "text-success font-semibold" : "text-danger font-semibold"}>
                    {exam.passed ? "bestanden" : "nicht bestanden"}
                  </span>
                  <span className="nums text-slate text-fine block">{formatDate(exam.day)}</span>
                </p>
                <DeleteEntryButton cardId={card.id} entryId={exam.id} what="Diese Prüfung" />
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-slate">Noch keine Prüfung eingetragen.</p>
        )}
        <details className="mt-5">
          <summary className="cursor-pointer font-semibold">Prüfung eintragen</summary>
          <ExamForm cardId={card.id} today={today} />
        </details>

        <details className="mt-12 border-t border-rule pt-6">
          <summary className="cursor-pointer font-semibold">Name, Nummer oder Zuständigkeit ändern</summary>
          <div className="mt-5">
            <DetailsForm
              cardId={card.id}
              details={{ name: card.name, phone: card.phone, email: card.email, staffId: card.staffId }}
              team={team}
            />
          </div>
          {can(user.role, "kalender.verwalten") && (
            <div className="mt-8">
              <DeleteCardButton cardId={card.id} name={card.name} />
            </div>
          )}
        </details>
        <BackLink />
      </div>
    </section>
  );
}

function Lessons({ cardId, lessons }: { cardId: string; lessons: CardLesson[] }) {
  return (
    <ul className="surface bg-paper divide-y divide-rule">
      {lessons.map((lesson) => (
        <li key={lesson.key} className="px-5 py-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-1">
          <p>
            <span className="nums font-semibold">{lessonWhen(lesson)}</span>
            <span className="text-slate text-fine block">
              {lesson.label}, {formatDuration(lesson.minutes)}
              {lesson.staffName && `, bei ${lesson.staffName}`}
              {lesson.entryId && ", nachgetragen"}
            </span>
          </p>
          {lesson.entryId && (
            <DeleteEntryButton cardId={cardId} entryId={lesson.entryId} what={`Die Lektion vom ${formatDate(lesson.day)}`} />
          )}
          {lesson.unlinkId && <UnlinkButton cardId={cardId} bookingId={lesson.unlinkId} />}
        </li>
      ))}
    </ul>
  );
}

function BackLink() {
  return (
    <Link
      href="/team/ausbildung"
      className="inline-block text-fine font-bold text-signal-ink underline underline-offset-4 mt-10"
    >
      Alle Ausbildungskarten
    </Link>
  );
}
