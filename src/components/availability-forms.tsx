"use client";

import Link from "next/link";
import { startTransition, useActionState, useState } from "react";
import { occurrences, ordinalLabel, SECOND_DAY_MAX_OFFSET } from "@/lib/availability-rules";
import { COURSE_SESSIONS_SHOWN } from "@/lib/course-horizon";
import {
  addExceptionAction,
  addOfferingDateAction,
  type AvailabilityState,
} from "@/app/team/verfuegbarkeit/actions";
import { addDays, daysBetween, formatDate, formatDayLong, fromMinutes, minutesSinceMidnight, weekdayName, zurichWeekday } from "@/lib/time";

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
  lessonTypeName,
  durationMinutes,
  course,
  today,
}: {
  person: string;
  lessonTypeId: string;
  lessonTypeName: string;
  durationMinutes: number;
  /** Kurse: auf Wunsch über zwei Kurstage. */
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
  const [repeat, setRepeat] = useState<Repeat>("einmalig");
  const repeating = repeat !== "einmalig";
  // Kurse über zwei Tage: VKU an zwei Abenden, Nothelfer Freitag und Samstag.
  const [twoDays, setTwoDays] = useState(false);
  const [day2, setDay2] = useState("");
  const [from2, setFrom2] = useState(DEFAULT_START);
  const [to2, setTo2] = useState(defaultEnd);
  const withSecond = course && twoDays;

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
    setTwoDays(false);
    setDay2("");
    setFrom2(DEFAULT_START);
    setTo2(defaultEnd);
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
          label={withSecond ? "1. Kurstag" : repeating ? "Erster Tag" : "Datum"}
          min={today}
          value={day}
          onChange={setDay}
          required
        />
        <TimeRange idPrefix={id("zeit")} from={from} to={to} onFrom={setFrom} onTo={setTo} />
      </div>

      {course && (
        <>
          <PillGroup
            legend="Kurstage"
            name="kurstage"
            options={[
              { value: "1", label: "1 Tag" },
              { value: "2", label: "2 Tage" },
            ]}
            value={twoDays ? "2" : "1"}
            onChange={(value) => {
              setTwoDays(value === "2");
              // Meist dieselbe Zeit wie am ersten Tag (VKU zweimal abends).
              setFrom2(from);
              setTo2(to);
            }}
          />
          {withSecond && (
            <div className="flex flex-wrap gap-x-5 gap-y-4 mt-4">
              <DayField
                id={id("datum2")}
                name="tag2"
                label="2. Kurstag"
                hint={repeating ? "Beim ersten Termin; die weiteren im selben Abstand." : undefined}
                min={day ? addDays(day, 1) : today}
                max={day ? addDays(day, SECOND_DAY_MAX_OFFSET) : undefined}
                value={day2}
                onChange={setDay2}
                required
              />
              <TimeRange
                idPrefix={id("zeit2")}
                names={["von2", "bis2"]}
                from={from2}
                to={to2}
                onFrom={setFrom2}
                onTo={setTo2}
              />
            </div>
          )}
        </>
      )}

      <PillGroup
        legend="Wiederholen"
        name="wiederholung"
        options={REPEAT_OPTIONS}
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
          to,
          course,
          second: withSecond ? { day: day2, from: from2, to: to2 } : null,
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
  second = null,
}: {
  repeat: Repeat;
  day: string;
  endDay?: string;
  from: string;
  to: string;
  course?: boolean;
  /** 2. Kurstag, wie im Formular gewählt. */
  second?: { day: string; from: string; to: string } | null;
}): { pattern: string; rest: string } | null {
  if (!day) return null;
  if (second && !second.day) return { pattern: "", rest: "Noch den 2. Kurstag wählen." };
  const sentence = plainSummary(repeat, day, endDay, from, to, second);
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
  second: { day: string; from: string; to: string } | null,
): { pattern: string; rest: string } {
  // Wortverbinder um den Strich: "08:00–13:00 Uhr" bricht nicht mittendrin um.
  const span = (a: string, b: string) => `${a}\u2060–\u2060${b}\u00a0Uhr`;
  let time = span(from, to);
  if (second) {
    const offset = daysBetween(day, second.day);
    time +=
      repeat === "einmalig"
        ? `, und ${formatDayLong(second.day)}, ${span(second.from, second.to)}`
        : `, und jeweils ${offset === 1 ? "am Tag darauf" : `${offset} Tage später`} (${weekdayName(zurichWeekday(second.day))}), ${span(second.from, second.to)}`;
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
}: {
  id: string;
  name: string;
  label: string;
  hint?: string;
  min?: string;
  max?: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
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
  summary: { pattern: string; rest: string } | null;
  pending: boolean;
}) {
  return (
    <div className="mt-5 pt-4 border-t border-deep/12 flex flex-wrap items-center gap-x-4 gap-y-3">
      <p className="text-fine flex-1 min-w-[12rem]" aria-live="polite">
        {summary ? (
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
}: {
  idPrefix: string;
  names?: [string, string];
  from?: string;
  to?: string;
  onFrom?: (value: string) => void;
  onTo?: (value: string) => void;
  defaultFrom?: string;
  defaultTo?: string;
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
          name={names[0]}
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
          name={names[1]}
          type="time"
          step={900}
          {...controlled(to, onTo, defaultTo)}
          className="field nums py-2 px-3 flex-1 min-w-0"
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
        {state.conflicts && state.conflicts.length > 0 && <AbsenceConflicts conflicts={state.conflicts} />}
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
function AbsenceConflicts({ conflicts }: { conflicts: NonNullable<AvailabilityState["conflicts"]> }) {
  const count = conflicts.length;
  return (
    <div role="alert" className="notice notice-warn mt-3">
      <p>
        {count === 1 ? "In dieser Zeit ist schon ein Termin gebucht." : `In dieser Zeit sind schon ${count} Termine gebucht.`}{" "}
        Die Abwesenheit sperrt nur neue Buchungen — bitte im Kalender absagen oder verschieben.
      </p>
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
            {conflict.secondDayOnly && " (2. Kurstag)"}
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
