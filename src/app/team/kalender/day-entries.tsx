"use client";

import { useEffect, useRef, useState } from "react";
import { BookingMenu, CourseMenu, type BookingMenuData } from "@/components/booking-menu";
import { CoursePeople } from "@/components/course-people";
import { DeleteExceptionButton } from "@/components/availability-delete";
import { telHref } from "@/lib/phone";
import type { CourseData } from "./booking-menu-data";

type DaySingle = {
  kind: "termin";
  id: string;
  timeLabel: string;
  staffName: string | null;
  menu: BookingMenuData;
  customerName: string;
  customerPhone: string | null;
  customerNote: string | null;
  lessonName: string | null;
  noShow: boolean;
  history: { label: string | null; warnings: string[] };
};

/** Ein Kurstag mit allen Anmeldungen. */
type DayCourse = {
  kind: "kurs";
  id: string;
  timeLabel: string;
  staffName: string | null;
  part: number | null;
  course: CourseData;
};

export type DayBooking = DaySingle | DayCourse;

export type DayAbsence = {
  id: string;
  staffId: string;
  timeLabel: string;
  note: string | null;
  lessonName: string | null;
  staffName: string | null;
};

type Selection = { kind: "buchung" | "abwesenheit"; id: string };

/**
 * Die Einträge eines Tages im Monatsraster: schmale Chips, die beim Klick
 * einen Dialog mit allen Angaben öffnen. Im Monat soll man den Überblick
 * behalten statt für jede Buchung die Seite zu wechseln — Absagen,
 * Verschieben und das Entfernen einer Abwesenheit gehen direkt von hier.
 */
export function DayEntries({
  bookings,
  absences,
  mayEditAvailability,
}: {
  bookings: DayBooking[];
  absences: DayAbsence[];
  mayEditAvailability: boolean;
}) {
  const [selected, setSelected] = useState<Selection | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const entry =
    selected?.kind === "buchung" ? bookings.find((candidate) => candidate.id === selected.id) ?? null : null;
  const booking = entry?.kind === "termin" ? entry : null;
  const course = entry?.kind === "kurs" ? entry : null;
  const absence =
    selected?.kind === "abwesenheit"
      ? absences.find((entry) => entry.id === selected.id) ?? null
      : null;

  // Ein Boolean als Abhängigkeit, kein Objekt: die Props kommen bei jedem
  // Server-Render neu, die Referenz ändert sich also ständig. Verschwindet
  // der gewählte Eintrag (abgesagt, entfernt), schliesst sich der Dialog.
  const isOpen = entry !== null || absence !== null;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) dialog.showModal();
    if (!isOpen && dialog.open) dialog.close();
  }, [isOpen]);

  return (
    <>
      <ul className="mt-1 space-y-0.5 flex-1">
        {absences.map((entry) => (
          <li key={entry.id}>
            <button
              type="button"
              onClick={() => setSelected({ kind: "abwesenheit", id: entry.id })}
              className="block w-full bg-concrete-dim hover:bg-deep/10 border-l-2 border-slate px-1.5 py-0.5 text-left text-[0.62rem] sm:text-[0.7rem] leading-tight text-slate transition-colors"
            >
              Abwesend
            </button>
          </li>
        ))}

        {bookings.map((entry) => (
          <li key={entry.id}>
            <button
              type="button"
              onClick={() => setSelected({ kind: "buchung", id: entry.id })}
              className="block w-full overflow-hidden whitespace-nowrap bg-deep/5 hover:bg-signal-tint border-l-2 border-deep px-0.5 sm:px-1.5 py-0.5 text-left text-[0.62rem] sm:text-[0.7rem] leading-tight transition-colors"
            >
              {/* Auf dem Telefon ist die Tageszelle rund 20 px breit —
                  „08:00“ brach dort als „08: / 00“ um. Ohne führende Null
                  passt die Zeit auf eine Zeile. */}
              <span className="nums font-bold sm:hidden">
                {entry.timeLabel.slice(0, 5).replace(/^0/, "")}
              </span>
              <span className="nums font-bold hidden sm:inline">{entry.timeLabel.slice(0, 5)}</span>
              <span className="hidden sm:inline">
                {" "}
                {entry.kind === "kurs" ? entry.course.title : entry.customerName}
              </span>
            </button>
          </li>
        ))}
      </ul>

      <dialog
        ref={dialogRef}
        onClose={() => setSelected(null)}
        className="m-auto w-[min(26rem,calc(100vw-2rem))] overflow-visible rounded-[var(--radius-surface)] border border-deep/20 bg-paper p-0 backdrop:bg-deep/50"
      >
        <div className="p-5">
          {booking && (
            <>
              <p className="nums text-fine font-bold">{booking.timeLabel}</p>
              <p className="text-base leading-snug mt-1">{booking.customerName}</p>
              {booking.noShow && <p className="text-fine font-semibold text-danger mt-0.5">Nicht erschienen</p>}
              {(booking.history.label || booking.history.warnings.length > 0) && (
                <p className="text-fine text-slate leading-snug mt-0.5">
                  {booking.history.label}
                  {booking.history.warnings.length > 0 && (
                    <span className="font-semibold text-danger">
                      {booking.history.label && " · "}
                      {booking.history.warnings.join(" · ")}
                    </span>
                  )}
                </p>
              )}
              <p className="text-fine text-slate leading-snug mt-0.5">
                {booking.lessonName}
                {booking.staffName ? ` · ${booking.staffName}` : ""}
              </p>
              {booking.customerPhone && (
                <a
                  href={telHref(booking.customerPhone)}
                  className="nums text-fine text-signal-ink font-semibold block mt-2"
                >
                  {booking.customerPhone}
                </a>
              )}
              {booking.customerNote && (
                <p className="text-fine text-slate mt-2">{booking.customerNote}</p>
              )}

              <DialogActions onClose={() => setSelected(null)}>
                <BookingMenu data={booking.menu} align="left" />
              </DialogActions>
            </>
          )}

          {course && (
            <>
              <p className="nums text-fine font-bold">{course.timeLabel}</p>
              <p className="nums text-base font-semibold leading-snug mt-1">{course.course.title}</p>
              <p className="text-fine text-slate leading-snug mt-0.5">
                {[course.part && `${course.part}. Kurstag`, course.staffName, course.course.waitingLabel]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              <div className="max-h-[50vh] overflow-y-auto">
                <CoursePeople data={course.course.people} open />
              </div>
              <DialogActions onClose={() => setSelected(null)}>
                {course.course.menu && <CourseMenu data={course.course.menu} align="left" />}
              </DialogActions>
            </>
          )}

          {absence && (
            <>
              <p className="text-fine font-bold">Abwesend</p>
              <p className="nums text-base leading-snug mt-1">{absence.timeLabel}</p>
              <p className="text-fine text-slate leading-snug mt-0.5">
                {absence.lessonName ?? "alle Angebote"}
                {absence.staffName ? ` · ${absence.staffName}` : ""}
              </p>
              {absence.note && <p className="text-fine text-slate mt-2">{absence.note}</p>}

              <DialogActions onClose={() => setSelected(null)}>
                {mayEditAvailability && (
                  <DeleteExceptionButton id={absence.id} person={absence.staffId} />
                )}
              </DialogActions>
            </>
          )}
        </div>
      </dialog>
    </>
  );
}

function DialogActions({
  children,
  onClose,
}: {
  children: React.ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="flex flex-wrap gap-4 items-center justify-between mt-5">
      <div className="flex flex-wrap gap-4 items-center">{children}</div>
      <button
        type="button"
        onClick={onClose}
        className="text-fine font-semibold text-slate underline underline-offset-2"
      >
        Schliessen
      </button>
    </div>
  );
}
