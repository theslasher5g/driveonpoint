/**
 * Prüfstand für Kurse über mehrere Tage (src/lib/course-parts.ts).
 *
 * Aufruf: npm run pruefen:kurstage — rechnet nur, braucht keine Datenbank.
 */
import {
  bookingColumns,
  bookingDays,
  bookingParts,
  courseFormatError,
  expandByDay,
  lastEnd,
  partsOf,
  partsOverlap,
  sameParts,
  seriesOverlap,
  sessionColumns,
  sessionDays,
  sessionParts,
} from "@/lib/course-parts";

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "  OK  " : " FEHL "} ${label}`);
  if (!ok) console.log(`         erwartet: ${JSON.stringify(expected)}  tatsächlich: ${JSON.stringify(actual)}`);
}

const weekly = [7, 14, 21].map((offset) => ({ offset, start: "18:00", end: "20:00" }));
const vku = partsOf("2027-03-15", "18:00", "20:00", weekly);

check("vier Kurstage mit Datum", vku.map((part) => part.day), ["2027-03-15", "2027-03-22", "2027-03-29", "2027-04-05"]);
check(
  "über die Zeitumstellung bleibt es 18 Uhr in Zürich",
  vku.map((part) => part.startsAt.toISOString().slice(11, 16)),
  ["17:00", "17:00", "16:00", "16:00"],
);
check("Ende ist das des letzten Kurstags", lastEnd(vku).toISOString(), "2027-04-05T18:00:00.000Z");

const booking = bookingColumns(vku);
check("Buchung: geschrieben und wieder gelesen", sameParts(bookingParts(booking), vku), true);
check("Buchung: alle vier Tage im Kalender", expandByDay([booking]).map((row) => row.partIndex), [0, 1, 2, 3]);
check("Serie: geschrieben und wieder gelesen", sessionDays(sessionColumns(weekly)), weekly);
check(
  "Serie: Zeiten mit Sekunden aus der Datenbank",
  sameParts(
    sessionParts(
      { ...sessionColumns(weekly), startTime: "18:00:00", endTime: "20:00:00", secondStartTime: "18:00:00", secondEndTime: "20:00:00" },
      "2027-03-15",
    ),
    vku,
  ),
  true,
);

const single = bookingColumns(partsOf("2027-01-11", "14:00", "14:45", []));
check("Fahrstunde: genau ein Termin", bookingParts(single).length, 1);
check("Fahrstunde: kein 2. Kurstag", single.secondStartsAt, null);

// Hat die vorherige Version geschrieben, kennt sie nur die Spalten second_*.
const moved = partsOf("2027-05-03", "18:00", "21:00", [{ offset: 2, start: "18:00", end: "21:00" }]);
const [day1, day2] = moved;
const byOldVersion = { startsAt: day1.startsAt, endsAt: day1.endsAt, secondStartsAt: day2.startsAt, secondEndsAt: day2.endsAt };
check("alte Version: neu gebucht", sameParts(bookingParts({ ...byOldVersion, furtherDays: [] }), moved), true);
check("alte Version: verschoben", sameParts(bookingParts({ ...byOldVersion, furtherDays: weekly }), moved), true);
check(
  "alte Version: auf einen Tag gekürzt",
  bookingDays({ ...byOldVersion, furtherDays: weekly, secondStartsAt: null, secondEndsAt: null }),
  [],
);

check("Überschneidung am 4. Kurstag", partsOverlap(vku, partsOf("2027-04-05", "19:15", "20:00", [])), true);
check("direkt danach ist frei", partsOverlap(vku, partsOf("2027-04-05", "20:00", "20:45", [])), false);
check("mit 15 Minuten Pause nicht mehr", partsOverlap(vku, partsOf("2027-04-05", "20:00", "20:45", []), 15 * 60_000), true);

const vkuError = (day: string, from: string, to: string, days: typeof weekly) =>
  courseFormatError("vku", partsOf(day, from, to, days));
check("VKU 2027 mit vier Tagen zu zwei Stunden", vkuError("2027-01-04", "18:00", "20:00", weekly), null);
check("VKU 2027 mit zwei Abenden abgelehnt", vkuError("2027-01-04", "18:00", "20:00", weekly.slice(0, 1)) !== null, true);
check("VKU 2027 mit 90 Minuten abgelehnt", vkuError("2027-01-04", "18:00", "19:30", weekly) !== null, true);
check(
  "VKU 2027: zwei Blöcke am selben Tag abgelehnt",
  vkuError("2027-01-04", "18:00", "20:00", [{ offset: 0, start: "20:00", end: "22:00" }, ...weekly.slice(0, 2)]) !== null,
  true,
);
check("VKU mit Beginn 2026: zwei Abende bleiben gültig", vkuError("2026-12-28", "18:00", "21:00", [{ offset: 2, start: "18:00", end: "21:00" }]), null);
check(
  "Nothilfekurs 2027 mit zwei Tagen gültig",
  courseFormatError("nothilfekurs", partsOf("2027-01-08", "18:00", "21:00", [{ offset: 1, start: "08:00", end: "16:00" }])),
  null,
);
check("Kurstag weiter als 35 Tage entfernt", courseFormatError("nothilfekurs", partsOf("2027-01-08", "18:00", "21:00", [{ offset: 36, start: "08:00", end: "16:00" }])) !== null, true);

check("Serie jede Woche stünde sich selbst im Weg", seriesOverlap("woechentlich", "2027-01-04", "18:00", "20:00", weekly) !== null, true);
check("Serie monatlich passt", seriesOverlap("monatlich", "2027-01-04", "18:00", "20:00", weekly), null);
check("Serie monatlich mit langem Kurs passt nicht", seriesOverlap("monatlich", "2027-01-04", "18:00", "20:00", [{ offset: 28, start: "18:00", end: "20:00" }]) !== null, true);

console.log(failures === 0 ? "\nAlle Prüfungen bestanden." : `\n${failures} Prüfung(en) fehlgeschlagen.`);
process.exit(failures === 0 ? 0 : 1);
