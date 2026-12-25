/**
 * Fehlerausgabe ohne Kundendaten.
 *
 * Drizzle hängt an jeden Datenbankfehler die eingesetzten Werte ("params: …"),
 * Nodemailer die abgelehnte Adresse. Ungefiltert stünden damit Name, Mail,
 * Telefon und sogar Absage-Links im Container-Protokoll — dort greift die
 * Löschfrist aus lib/retention.ts nicht.
 *
 * Ausgegeben werden nur Art, Fehlercode, Meldung und Aufrufstelle. Statt jede
 * einzelne Ausgabestelle anzupassen, bereinigt `installSafeConsole` zentral
 * alles, was über console.error läuft: auch Fehler, die Next selbst ausgibt,
 * und Stellen, die später dazukommen.
 */

const MAIL_ADDRESS = /[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g;
const MAX_CAUSES = 4;

export function maskText(text: string): string {
  // Alles ab "params:" sind eingesetzte Werte und kann über mehrere Zeilen
  // gehen (Bemerkungsfeld) — deshalb bis zum Ende abschneiden.
  const params = text.search(/\bparams:/);
  const safe = params >= 0 ? `${text.slice(0, params)}params: [entfernt]` : text;
  return safe.replace(MAIL_ADDRESS, "[Adresse entfernt]");
}

export function describeError(error: unknown, depth = 0): string {
  if (!(error instanceof Error)) {
    return typeof error === "string" ? maskText(error) : `Unbekannter Fehler (${typeof error})`;
  }

  const extra = error as Error & { code?: unknown; constraint?: unknown; digest?: unknown };
  const tags = [
    typeof extra.code === "string" ? `code=${extra.code}` : "",
    typeof extra.constraint === "string" ? `constraint=${extra.constraint}` : "",
    typeof extra.digest === "string" ? `digest=${extra.digest}` : "",
  ].filter(Boolean);

  // Nur die Aufrufzeilen: der Kopf des Stacks wiederholt die volle Meldung.
  const frames = (error.stack ?? "")
    .split("\n")
    .filter((line) => /^\s+at .*[:)]/.test(line) && /:\d+:\d+\)?$/.test(line))
    .slice(0, 12);

  const head = `${error.name}: ${maskText(error.message)}${tags.length > 0 ? ` [${tags.join(" ")}]` : ""}`;
  const cause =
    error.cause !== undefined && depth < MAX_CAUSES
      ? `\nUrsache: ${describeError(error.cause, depth + 1)}`
      : "";
  return [head, ...frames].join("\n") + cause;
}

const INSTALLED = Symbol.for("driveonpoint.safe-console");

/** Einmal beim Serverstart, siehe src/instrumentation.ts. */
export function installSafeConsole(): void {
  const target = console as typeof console & { [INSTALLED]?: boolean };
  if (target[INSTALLED]) return;
  target[INSTALLED] = true;

  for (const level of ["error", "warn"] as const) {
    const original = console[level].bind(console);
    console[level] = (...values: unknown[]) =>
      original(
        ...values.map((value) =>
          value instanceof Error ? describeError(value) : typeof value === "string" ? maskText(value) : value,
        ),
      );
  }
}
