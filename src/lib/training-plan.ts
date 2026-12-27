/**
 * Lernziele der Ausbildungskarte, gegliedert in die vier üblichen Stufen der
 * Fahrausbildung. Ohne "server-only": die Karte zum Antippen braucht sie im
 * Browser.
 *
 * Die Kürzel stehen in der Datenbank. Texte lassen sich frei ändern, ein
 * Kürzel nicht — sonst verschwindet der eingetragene Stand.
 */
export const TRAINING_PLAN = [
  {
    title: "Vorschulung",
    goal: "Fahrzeug kennen und bedienen",
    items: [
      { key: "fahrzeugkontrolle", label: "Fahrzeug kontrollieren" },
      { key: "sitz-spiegel", label: "Sitz, Gurt und Spiegel einstellen" },
      { key: "bedienung", label: "Bedienelemente und Anzeigen" },
      { key: "anfahren", label: "Anfahren und anhalten" },
      { key: "lenken", label: "Lenken" },
      { key: "schalten", label: "Schalten oder Automatik bedienen" },
      { key: "bremsen", label: "Bremsen dosieren" },
    ],
  },
  {
    title: "Grundschulung",
    goal: "Abläufe sicher beherrschen",
    items: [
      { key: "blicktechnik", label: "Blicktechnik und Spur halten" },
      { key: "rundumblick", label: "Kontrollblicke und toter Winkel" },
      { key: "tempo", label: "Geschwindigkeit anpassen" },
      { key: "berg", label: "Anfahren am Berg" },
      { key: "rueckwaerts", label: "Rückwärtsfahren" },
      { key: "wenden", label: "Wenden" },
    ],
  },
  {
    title: "Hauptschulung",
    goal: "Im Verkehr fahren",
    items: [
      { key: "einspuren", label: "Einspuren und Fahrstreifen wechseln" },
      { key: "abbiegen", label: "Links und rechts abbiegen" },
      { key: "vortritt", label: "Vortritt und Rechtsvortritt" },
      { key: "lichtsignale", label: "Lichtsignale und Signalisation" },
      { key: "kreisel", label: "Kreisel" },
      { key: "fussgaenger", label: "Fussgängerstreifen und Schulen" },
      { key: "velo-tram", label: "Velos, Tram und Bus" },
      { key: "kreuzen", label: "Kreuzen und vorbeifahren" },
      { key: "ausserorts", label: "Ausserorts und Überholen" },
      { key: "autobahn", label: "Autobahn und Autostrasse" },
    ],
  },
  {
    title: "Perfektionsschulung",
    goal: "Selbständig und vorausschauend fahren",
    items: [
      { key: "parkieren-seitlich", label: "Seitwärts parkieren" },
      { key: "parkieren-feld", label: "In Felder parkieren, vorwärts und rückwärts" },
      { key: "notbremsung", label: "Notbremsung" },
      { key: "gefahren", label: "Gefahren früh erkennen" },
      { key: "wegweiser", label: "Selbständig nach Wegweisern fahren" },
      { key: "nacht-wetter", label: "Nacht, Regen und schlechte Sicht" },
      { key: "assistenz", label: "Assistenzsysteme" },
      { key: "umwelt", label: "Umweltschonend fahren" },
      { key: "probepruefung", label: "Probeprüfung" },
    ],
  },
] as const;

export const TRAINING_ITEMS: readonly { key: string; label: string }[] = TRAINING_PLAN.flatMap(
  (stage) => [...stage.items],
);

/** Drei Stufen; nichts eingetragen heisst "noch nicht behandelt". */
export const LEVELS = [
  { value: 1, label: "Eingeführt" },
  { value: 2, label: "Geübt" },
  { value: 3, label: "Selbständig" },
] as const;

export type Level = (typeof LEVELS)[number]["value"];

/** Stufe je Lernziel, mit dem Tag, an dem sie eingetragen wurde. */
export type Progress = Record<string, { level: Level; day: string }>;

export const STUDENT_ENTRY_KINDS = ["praxis", "theorie", "pruefung-theorie", "pruefung-praxis"] as const;
export type StudentEntryKind = (typeof STUDENT_ENTRY_KINDS)[number];

export const masteredCount = (progress: Progress, keys: readonly { key: string }[] = TRAINING_ITEMS) =>
  keys.filter(({ key }) => progress[key]?.level === 3).length;

/** "9 Std. 45 Min." */
export function formatDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} Min.`;
  return rest === 0 ? `${hours} Std.` : `${hours} Std. ${rest} Min.`;
}
