"use client";

import Link from "next/link";
import { startTransition, useActionState, useState } from "react";
import { occurrences, ordinalLabel } from "@/lib/availability-rules";
import {
  COURSE_MAX_OFFSET,
  courseFormat,
  courseFormatError,
  furtherDaysOf,
  partsOf,
  seriesOverlap,
  type SlotPart,
} from "@/lib/course-parts";
import { COURSE_SESSIONS_SHOWN } from "@/lib/course-horizon";
import {
  addExceptionAction,
  addOfferingDateAction,
  type AvailabilityState,
} from "@/app/team/verfuegbarkeit/actions";
import { addDays, daysBetween, formatDate, formatDayLong, formatDayShort, fromMinutes, minutesSinceMidnight, weekdayName, zurichWeekday } from "@/lib/time";

const EMPTY: AvailabilityState = {};

/**
 * Selbst abschicken statt über `action`: React leert ein Formular nach jeder
 * Rückmeldung, auch nach einem Fehler — dann war alles Eingetippte weg.
 * `action` bleibt am Formular stehen, damit es auch ohne Skript geht.
 */
function submitKeepingValues(action: (formData: FormData) => void) {
  return (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => action(formData));
  };
}
const DEFAULT_START = "08:00";

/** Von Hand geänderte Angaben eines weiteren Kurstags. */
type FurtherEdit = { offset?: number; from?: string; to?: string };

type Summary = { pattern: string; rest: string; problem?: boolean };

type Repeat = "einmalig" | "taeglich" | "woechentlich" | "monatlich";

const REPEAT_OPTIONS: { value: Repeat; label: string }[] = [
  { value: "einmalig", label: "Nur einmal" },
  { value: "taeglich", label: "Jeden Tag" },
  { value: "woechentlich", label: "Jede Woche" },
  { value: "monatlich", label: "Jeden Monat" },
];

/**
 * Zeit für Fahrstunde oder Schnupperstunde an einem Datum, wie bei den
 * Kursterminen. Die Fahrstunde lässt sich zusätzlich wiederholen: täglich,
 * jede Woche am selben Wochentag oder jeden Monat am selben Kalendertag.
 *
 * Aufgebaut wie ein Satz, der sich von oben nach unten liest: wann, wie oft,
 * bis wann. Unten steht derselbe Satz ausgeschrieben neben dem Knopf, damit
 * vor dem Eintragen klar ist, was entsteht.
 */
export function OfferingDateForm({
  person,
  lessonTypeId,
  slug,
  lessonTypeName,
  durationMinutes,
  course,
  today,
}: {
  person: string;
  lessonTypeId: string;
  slug: string;
  lessonTypeName: string;
  durationMinutes: number;
  /** Kurse: auf Wunsch über mehrere Kurstage. */
  course: boolean;
  today: string;
}) {
  const [state, action, pending] = useActionState(addOfferingDateAction, EMPTY);
  // Ein Zeitfenster kürzer als die Termindauer zeigt nie einen buchbaren
  // Slot — der Vorschlag passt sich darum je Angebot an.
  const defaultEnd = fromMinutes(minutesSinceMidnight(DEFAULT_START) + durationMinutes);
  const [day, setDay] = useState("");
  const [endDay, setEndDay] = useState("");
  const [from, setFrom] = useState(DEFAULT_START);
  const [to, setTo] = useState(defaultEnd);
  const [chosenRepeat, setRepeat] = useState<Repeat>("einmalig");
  // Kurse über mehrere Tage: VKU an vier Tagen, Nothelfer Freitag und
  // Samstag. Gemerkt wird nur, was jemand von Hand geändert hat, und beim
  // Datum der Abstand zum 1. Kurstag: verschiebt der sich, wandern die
  // anderen mit; ändert sich die Uhrzeit, gilt sie für alle.
  const [chosenDays, setChosenDays] = useState(1);
  const [edits, setEdits] = useState<FurtherEdit[]>([]);

  // Was die Verordnung vorschreibt, lässt sich nicht anders eintragen.
  const format = course ? courseFormat(slug, day || today) : null;
  const dayCount = !course ? 1 : (format?.days ?? chosenDays);
  const endFor = (start: string, end: string) =>
    format && start
      ? fromMinutes(Math.min(minutesSinceMidnight(start) + format.minutes, 23 * 60 + 59))
      : end;
  const end = endFor(from, to);
  const step = format || dayCount > 2 ? 7 : 1;
  const further = Array.from({ length: dayCount - 1 }, (_, index) => {
    const edit = edits[index] ?? {};
    const start = edit.from ?? from;
    return {
      day: day ? addDays(day, edit.offset ?? step * (index + 1)) : "",
      from: start,
      to: endFor(start, edit.to ?? to),
    };
  });
  const editDay = (index: number, change: FurtherEdit) =>
    setEdits((current) => {
      const next = [...current];
      next[index] = { ...next[index], ...change };
      return next;
    });
  const severalDays = dayCount > 1;
  // Ein Kurs über mehrere Tage kann nicht jeden Tag neu beginnen.
  const repeat = severalDays && chosenRepeat === "taeglich" ? "einmalig" : chosenRepeat;
  const repeating = repeat !== "einmalig";

  const parts =
    course && day && from && end && further.every((next) => next.from && next.to)
      ? [
          ...partsOf(day, from, end, []),
          ...further.flatMap((next) => partsOf(next.day, next.from, next.to, [])),
        ]
      : null;

  // Eingetragen: leer für den nächsten Eintrag. Nach einem Fehler bleibt
  // alles stehen, damit nur die eine Angabe zu korrigieren ist.
  const [handled, setHandled] = useState(state);
  if (state !== handled) setHandled(state);
  if (state !== handled && state.ok) {
    setDay("");
    setEndDay("");
    setFrom(DEFAULT_START);
    setTo(defaultEnd);
    setRepeat("einmalig");
    setChosenDays(1);
    setEdits([]);
  }

  const id = (name: string) => `${name}-${lessonTypeId}`;

  return (
    <form action={action} onSubmit={submitKeepingValues(action)} className="rounded-[var(--radius-control)] bg-concrete p-4 sm:p-5">
      <input type="hidden" name="person" value={person} />
      <input type="hidden" name="lessonTypeId" value={lessonTypeId} />
      <h3 className="text-fine font-bold mb-3">
        {course ? "Kurstermin" : "Zeit"} für {lessonTypeName} hinzufügen
      </h3>
      <Feedback state={state} />

      <div className="flex flex-wrap gap-x-5 gap-y-4 mt-3">
        <DayField
          id={id("datum")}
          name="tag"
          label={severalDays ? "1. Kurstag" : repeating ? "Erster Tag" : "Datum"}
          min={today}
          value={day}
          onChange={setDay}
          required
        />
        <TimeRange idPrefix={id("zeit")} from={from} to={end} onFrom={setFrom} onTo={setTo} fixedEnd={!!format} />
      </div>

      {course && (
        <>
          <input
            type="hidden"
            name="weitereTage"
            value={JSON.stringify(further.map((next) => ({ tag: next.day, von: next.from, bis: next.to })))}
          />
          {format ? (
            <p className="text-fine text-slate mt-5">
              <strong className="font-semibold text-deep">{format.days} Kurstage</strong> zu je{" "}
              {format.minutes / 60} Stunden inklusive Pause, höchstens {format.maxCapacity} Personen. So
              verlangt es die Verordnung ab {formatDate(format.from)}.
            </p>
          ) : (
            <PillGroup
              legend="Kurstage"
              name="kurstage"
              options={[1, 2, 3, 4].map((count) => ({
                value: String(count),
                label: count === 1 ? "1 Tag" : `${count} Tage`,
              }))}
              value={String(chosenDays)}
              onChange={(value) => {
                setChosenDays(Number(value));
                setEdits([]);
              }}
            />
          )}
          {further.map((next, index) => (
            <div key={index} className="flex flex-wrap gap-x-5 gap-y-4 mt-4">
              <DayField
                id={id(`datum${index + 2}`)}
                label={`${index + 2}. Kurstag`}
                hint={
                  repeating && index === 0 ? "Beim ersten Kurs; die weiteren im selben Abstand." : undefined
                }
                min={day ? addDays(day, 1) : today}
                max={day ? addDays(day, COURSE_MAX_OFFSET) : undefined}
                value={next.day}
                onChange={(value) => value && editDay(index, { offset: daysBetween(day, value) })}
                disabled={!day}
                required
              />
              <TimeRange
                idPrefix={id(`zeit${index + 2}`)}
                names={null}
                from={next.from}
                to={next.to}
                onFrom={(value) => editDay(index, { from: value })}
                onTo={(value) => editDay(index, { to: value })}
                fixedEnd={!!format}
              />
            </div>
          ))}
        </>
      )}

      <PillGroup
        legend="Wiederholen"
        name="wiederholung"
        options={REPEAT_OPTIONS.filter((option) => !severalDays || option.value !== "taeglich")}
        value={repeat}
        onChange={(value) => setRepeat(value as Repeat)}
      />

      {repeating && (
        <div className="mt-5">
          <DayField
            id={id("ende")}
            name="tagBis"
            label="Endet am"
            hint="Leer lassen, wenn es kein Ende gibt."
            min={day || today}
            value={endDay}
            onChange={setEndDay}
          />
        </div>
      )}

      <FormFooter
        pending={pending}
        summary={summarize({
          repeat,
          day,
          endDay,
          from,
          to: end,
          course,
          slug,
          parts,
        })}
      />
    </form>
  );
}

/** Der Eintrag als Satz, etwa "Jeden Mittwoch, 08:00–08:45 Uhr, ab 14. Oktober 2026." */
function summarize({
  repeat,
  day,
  endDay,
  from,
  to,
  course = false,
  slug = "",
  parts = null,
}: {
  repeat: Repeat;
  day: string;
  endDay?: string;
  from: string;
  to: string;
  course?: boolean;
  slug?: string;
  /** Kurse: alle Kurstage, wie im Formular gewählt. */
  parts?: SlotPart[] | null;
}): Summary | null {
  if (!day) return null;
  if (course && !parts) return { pattern: "", rest: "Noch jeden Kurstag mit Uhrzeit angeben." };
  // Was nicht geht, gleich beim Ausfüllen sagen statt erst nach dem Absenden.
  const further = parts ? furtherDaysOf(parts) : [];
  const problem =
    parts &&
    (courseFormatError(slug, parts) ??
      (repeat === "einmalig" ? null : seriesOverlap(repeat, day, from, to, further)));
  if (problem) return { pattern: "", rest: problem, problem: true };
  const sentence = plainSummary(repeat, day, endDay, from, to, parts);
  if (!course || repeat === "einmalig") return sentence;
  // Kursserie: mit Ende sagen, wie viele Kurstermine es werden; ohne Ende,
  // dass beim Buchen jeweils nur die nächsten erscheinen.
  if (!endDay || endDay < day) {
    return {
      ...sentence,
      rest: `${sentence.rest} Beim Buchen erscheinen jeweils die nächsten ${COURSE_SESSIONS_SHOWN} Kurstermine.`,
    };
  }
  const count = occurrences(repeat, day, endDay).length;
  return {
    ...sentence,
    rest: `${sentence.rest} Das gibt ${count} ${count === 1 ? "Kurstermin" : "Kurstermine"}.`,
  };
}

function plainSummary(
  repeat: Repeat,
  day: string,
  endDay: string | undefined,
  from: string,
  to: string,
  parts: SlotPart[] | null,
): Summary {
  // Wortverbinder um den Strich: "08:00–13:00 Uhr" bricht nicht mittendrin um.
  const span = (a: string, b: string) => `${a}\u2060–\u2060${b}\u00a0Uhr`;
  let time = span(from, to);
  for (const part of parts?.slice(1) ?? []) {
    const offset = daysBetween(day, part.day);
    time +=
      repeat === "einmalig"
        ? `, und ${formatDayShort(part.day)}, ${span(part.time, part.endTime)}`
        : `, und ${offset === 1 ? "am Tag darauf" : `${offset} Tage später`}, ${span(part.time, part.endTime)}`;
  }
  const until = endDay && endDay >= day ? ` bis ${formatDate(endDay)}` : "";
  switch (repeat) {
    case "taeglich":
      return { pattern: "Jeden Tag", rest: `, ${time}, ab ${formatDate(day)}${until}. Auch am Wochenende.` };
    case "woechentlich":
      return {
        pattern: `Jeden ${weekdayName(zurichWeekday(day))}`,
        rest: `, ${time}, ab ${formatDate(day)}${until}.`,
      };
    case "monatlich":
      return {
        pattern: `Jeden ${ordinalLabel(day)} ${weekdayName(zurichWeekday(day))} im Monat`,
        rest: `, ${time}, ab ${formatDate(day)}${until}.`,
      };
    default:
      return { pattern: formatDayLong(day), rest: `, ${time}.` };
  }
}

/** Auswahlknöpfe statt Dropdown: alle Möglichkeiten auf einen Blick. */
function PillGroup({
  legend,
  name,
  options,
  value,
  onChange,
}: {
  legend: string;
  name: string;
  options: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <fieldset className="mt-5">
      <legend className="field-label text-fine">{legend}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <label key={option.value} className="cursor-pointer">
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
              className="peer sr-only"
            />
            <span className="block rounded-full border border-deep/30 bg-paper px-4 py-2 text-fine font-semibold text-deep/80 transition-colors hover:border-deep/60 peer-checked:border-deep peer-checked:bg-deep peer-checked:text-paper peer-focus-visible:outline-3 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-signal">
              {option.label}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function DayField({
  id,
  name,
  label,
  hint,
  min,
  max,
  value,
  onChange,
  required,
  disabled,
}: {
  id: string;
  /** Fehlt bei weiteren Kurstagen: die gehen als ein Feld mit. */
  name?: string;
  label: string;
  hint?: string;
  min?: string;
  max?: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  disabled?: boolean;
}) {
  return (
    <div className="w-[11.5rem] max-w-full">
      <label className="field-label text-fine" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        name={name}
        type="date"
        min={min}
        max={max}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="field nums py-2"
        aria-describedby={hint ? `${id}-hinweis` : undefined}
        required={required}
        disabled={disabled}
      />
      {hint && (
        <p id={`${id}-hinweis`} className="field-hint">
          {hint}
        </p>
      )}
    </div>
  );
}

/** Zusammenfassung links, Knopf rechts — der letzte Blick vor dem Eintragen. */
function FormFooter({
  summary,
  pending,
}: {
  summary: Summary | null;
  pending: boolean;
}) {
  return (
    <div className="mt-5 pt-4 border-t border-deep/12 flex flex-wrap items-center gap-x-4 gap-y-3">
      <p className="text-fine flex-1 min-w-[12rem]" aria-live="polite">
        {summary?.problem ? (
          <span className="font-semibold text-danger">{summary.rest}</span>
        ) : summary ? (
          <>
            <strong className="font-semibold">{summary.pattern}</strong>
            {summary.rest}
          </>
        ) : (
          <span className="text-slate">Wähle ein Datum.</span>
        )}
      </p>
      <Submit label="Eintragen" busy="…" pending={pending} />
    </div>
  );
}

/**
 * Abwesenheiten: Ferien, Arzttermin, Weiterbildung. Zusätzliche Zeiten
 * trägt man beim jeweiligen Angebot ein, damit klar ist, wofür sie gelten.
 */
export function AvailabilityExceptionForm({
  person,
  offerings,
}: {
  person: string;
  offerings: { id: string; name: string }[];
}) {
  const [exceptionState, exceptionAction, pending] = useActionState(addExceptionAction, EMPTY);
  // Standard ist der ganze Tag: mit einer vorgeschlagenen Uhrzeit blieben die
  // Abende während der Ferien buchbar, ohne dass es jemandem auffiel.
  const [wholeDay, setWholeDay] = useState(true);

  // Nach dem Eintragen ein frisches Formular (neuer `key`), nach einem
  // Fehler bleibt das Eingetippte stehen.
  const [handled, setHandled] = useState(exceptionState);
  const [round, setRound] = useState(0);
  if (exceptionState !== handled) {
    setHandled(exceptionState);
    if (exceptionState.ok) {
      setRound(round + 1);
      setWholeDay(true);
    }
  }

  return (
    <form
      action={exceptionAction}
      onSubmit={submitKeepingValues(exceptionAction)}
      className="surface bg-paper p-4 mt-5"
    >
      <input type="hidden" name="person" value={person} />
      <input type="hidden" name="art" value="abwesend" />
      <h3 className="text-fine font-bold mb-3">Abwesenheit eintragen</h3>
      <Feedback state={exceptionState} />

      <div key={round} className="flex flex-wrap items-end gap-3 mt-3">
        <div className="min-w-[9rem]">
          <label className="field-label text-fine" htmlFor="tag">
            Erster Tag
          </label>
          <input id="tag" name="tag" type="date" className="field nums py-2" required />
        </div>

        <div className="min-w-[9rem]">
          <label className="field-label text-fine" htmlFor="tagBis">
            Letzter Tag <span className="font-normal text-slate">(freiwillig)</span>
          </label>
          <input id="tagBis" name="tagBis" type="date" className="field nums py-2" />
        </div>

        <label className="flex items-center gap-2.5 py-2.5 cursor-pointer text-fine font-semibold">
          <input
            type="checkbox"
            name="ganztags"
            value="ja"
            checked={wholeDay}
            onChange={(event) => setWholeDay(event.target.checked)}
            className="w-5 h-5 accent-signal"
          />
          Ganzer Tag
        </label>

        {!wholeDay && <TimeRange idPrefix="ausnahme" defaultFrom="08:00" defaultTo="17:00" />}

        {offerings.length > 1 && (
          <div className="min-w-[11rem] flex-1">
            <label className="field-label text-fine" htmlFor="lessonTypeId">
              Gilt für
            </label>
            <select id="lessonTypeId" name="lessonTypeId" className="field py-2" defaultValue="">
              <option value="">Alle Angebote</option>
              {offerings.map((offering) => (
                <option key={offering.id} value={offering.id}>
                  nur {offering.name}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="min-w-[13rem] flex-1">
          <label className="field-label text-fine" htmlFor="notiz">
            Notiz <span className="font-normal text-slate">(freiwillig)</span>
          </label>
          <input
            id="notiz"
            name="notiz"
            maxLength={120}
            className="field py-2"
            placeholder="Ferien, Weiterbildung, Arzttermin"
          />
        </div>

        <Submit label="Eintragen" busy="…" pending={pending} />
      </div>
    </form>
  );
}

/**
 * Von und Bis als ein Feld "Uhrzeit": zwei Zeiten, die zusammengehören,
 * stehen auch zusammen, statt als zwei lose Felder irgendwo im Formular.
 */
function TimeRange({
  idPrefix,
  names = ["von", "bis"],
  from,
  to,
  onFrom,
  onTo,
  defaultFrom,
  defaultTo,
  fixedEnd = false,
}: {
  idPrefix: string;
  /** Feldnamen; null: die Werte gehen in einem anderen Feld mit. */
  names?: [string, string] | null;
  from?: string;
  to?: string;
  onFrom?: (value: string) => void;
  onTo?: (value: string) => void;
  defaultFrom?: string;
  defaultTo?: string;
  /** Vorgeschriebene Dauer: das Ende ergibt sich aus dem Beginn. */
  fixedEnd?: boolean;
}) {
  const controlled = (value: string | undefined, onChange?: (value: string) => void, fallback?: string) =>
    onChange
      ? { value, onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChange(event.target.value) }
      : { defaultValue: fallback };

  return (
    <fieldset className="min-w-0">
      <legend className="field-label text-fine">Uhrzeit</legend>
      <div className="flex items-center gap-2 max-w-[19rem]">
        <label className="sr-only" htmlFor={`${idPrefix}-von`}>
          Von
        </label>
        <input
          id={`${idPrefix}-von`}
          name={names?.[0]}
          type="time"
          step={900}
          {...controlled(from, onFrom, defaultFrom)}
          className="field nums py-2 px-3 flex-1 min-w-0"
          required
        />
        <span aria-hidden="true" className="text-slate">
          bis
        </span>
        <label className="sr-only" htmlFor={`${idPrefix}-bis`}>
          Bis
        </label>
        <input
          id={`${idPrefix}-bis`}
          name={names?.[1]}
          type="time"
          step={900}
          {...controlled(to, onTo, defaultTo)}
          readOnly={fixedEnd}
          className={`field nums py-2 px-3 flex-1 min-w-0 ${fixedEnd ? "bg-concrete text-slate" : ""}`}
          required
        />
      </div>
    </fieldset>
  );
}

function Feedback({ state }: { state: AvailabilityState }) {
  if (state.error) {
    return (
      <p role="alert" className="notice notice-error">
        {state.error}
      </p>
    );
  }
  if (state.ok) {
    return (
      <>
        <p role="status" className="notice notice-success">
          {state.ok}
        </p>
        {state.conflicts && state.conflicts.length > 0 && (
          <AbsenceConflicts conflicts={state.conflicts} resolveHref={state.resolveHref} />
        )}
        {state.blocked && state.blocked.length > 0 && (
          <div role="alert" className="notice notice-warn mt-3">
            <p>
              Noch nicht buchbar, weil etwas anderes im Weg ist. Verschiebe oder entferne es, dann
              erscheint der Kurs von selbst in der Buchung.
            </p>
            <ul className="mt-2 space-y-1 font-normal">
              {state.blocked.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </div>
        )}
      </>
    );
  }
  return null;
}

/**
 * Bereits gebuchte Termine in der eben eingetragenen Abwesenheit. Die
 * Abwesenheit sperrt nur neue Buchungen; diese hier stehen weiter im
 * Kalender und müssen dort abgesagt oder verschoben werden.
 */
function AbsenceConflicts({
  conflicts,
  resolveHref,
}: {
  conflicts: NonNullable<AvailabilityState["conflicts"]>;
  resolveHref?: string;
}) {
  const count = conflicts.length;
  return (
    <div role="alert" className="notice notice-warn mt-3">
      <p>
        {count === 1 ? "In dieser Zeit ist schon ein Termin gebucht." : `In dieser Zeit sind schon ${count} Termine gebucht.`}{" "}
        Die Abwesenheit sperrt nur neue Buchungen
        {resolveHref ? "." : " — bitte im Kalender absagen oder verschieben."}
      </p>
      {resolveHref && (
        <Link href={resolveHref} className="btn btn-outline py-2 px-3.5 text-fine mt-3">
          Vertretung suchen oder absagen
        </Link>
      )}
      <ul className="mt-2 space-y-1 font-normal">
        {conflicts.map((conflict) => (
          <li key={conflict.bookingId}>
            <Link
              href={`/team/kalender?ansicht=woche&woche=${conflict.day}`}
              className="underline underline-offset-2 nums"
            >
              {formatDayLong(conflict.day)}, {conflict.time} Uhr
            </Link>
            {" · "}
            {conflict.lessonName}
            {conflict.customerName
              ? ` · ${conflict.customerName}`
              : ` · ${conflict.participants} ${conflict.participants === 1 ? "Anmeldung" : "Anmeldungen"}`}
            {conflict.courseDays.length > 0 &&
              ` (betroffen: ${conflict.courseDays.map((number) => `${number}.`).join(", ")} Kurstag)`}
            {conflict.pending && " (noch nicht bestätigt)"}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Submit({ label, busy, pending }: { label: string; busy: string; pending: boolean }) {
  return (
    <button type="submit" className="btn btn-primary py-2 px-4 text-fine" disabled={pending}>
      {pending ? busy : label}
    </button>
  );
}
