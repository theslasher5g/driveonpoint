"use client";

import { useState } from "react";
import { monthName } from "@/lib/time";

/**
 * Zeitraum wählen, anzeigen oder herunterladen.
 *
 * Die Downloads sind Knöpfe desselben Formulars, keine fertigen Links: sie
 * nehmen immer den Zeitraum, der gerade in den Feldern steht. Als Link
 * lieferten sie den zuletzt angezeigten — wer „Dezember“ wählte und gleich
 * herunterlud, bekam unbemerkt das ganze Jahr. Der Zeitraum steht deshalb
 * auch auf den Knöpfen.
 */
export function PeriodForm({
  years,
  year,
  month,
}: {
  years: number[];
  year: number;
  month: number | undefined;
}) {
  const [chosenYear, setChosenYear] = useState(String(year));
  const [chosenMonth, setChosenMonth] = useState(month ? String(month) : "");
  const period = chosenMonth ? `${monthName(Number(chosenMonth))} ${chosenYear}` : `Jahr ${chosenYear}`;

  return (
    <form method="get" action="/team/buchhaltung" className="mt-8 flex flex-wrap items-end gap-4">
      <div>
        <label className="field-label" htmlFor="jahr">
          Jahr
        </label>
        <select
          id="jahr"
          name="jahr"
          className="field nums h-[52px]"
          value={chosenYear}
          onChange={(event) => setChosenYear(event.target.value)}
        >
          {years.map((entry) => (
            <option key={entry} value={entry}>
              {entry}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label className="field-label" htmlFor="monat">
          Monat
        </label>
        <select
          id="monat"
          name="monat"
          className="field h-[52px]"
          value={chosenMonth}
          onChange={(event) => setChosenMonth(event.target.value)}
        >
          <option value="">Ganzes Jahr</option>
          {Array.from({ length: 12 }, (_, index) => index + 1).map((entry) => (
            <option key={entry} value={entry}>
              {monthName(entry)}
            </option>
          ))}
        </select>
      </div>
      <button type="submit" className="btn btn-outline h-[52px] sm:min-w-60">
        Anzeigen
      </button>
      <button
        type="submit"
        formAction="/team/buchhaltung/export/pdf"
        className="btn btn-primary h-[52px] sm:min-w-60"
      >
        PDF für {period} herunterladen
      </button>
      <button
        type="submit"
        formAction="/team/buchhaltung/export"
        className="btn btn-outline h-[52px] sm:min-w-60"
      >
        CSV für {period} herunterladen
      </button>
    </form>
  );
}
