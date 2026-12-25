import { bootstrapDatabase, pingDatabase } from "./bootstrap";

/**
 * Ob die Datenbank erreichbar UND auf dem Stand dieser Programmversion ist.
 *
 * Ein "select 1" allein genügt nicht: nach einer gescheiterten Migration
 * antwortet die Datenbank einwandfrei, aber jede Abfrage auf eine neue Spalte
 * schlägt fehl — die Seite wäre kaputt und die Bereitschaftsprüfung grün.
 *
 * Der Zustand liegt auf globalThis, weil Next src/instrumentation.ts und die
 * Routen getrennt bündelt: eine gewöhnliche Modulvariable gäbe es zweimal.
 */
type Preparation = "läuft" | "bereit" | "gescheitert";
const shared = globalThis as unknown as { __dopDatabase?: Preparation };

export type DatabaseStatus = "ok" | "nicht erreichbar" | "nicht bereit";

/**
 * Unter dem Zeitlimit von Docker (5 s, siehe Dockerfile) und der
 * Serverüberwachung (10 s): hängt nur die Datenbank, muss trotzdem rechtzeitig
 * eine Antwort kommen. Sonst sieht es aus, als hinge die Anwendung, und die
 * Selbstheilung startet sie vergeblich neu.
 */
const PING_TIMEOUT_MS = 3_000;

const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;

/** Fehlercodes, bei denen Warten hilft: Netz, Neustart, zu viele Verbindungen. */
const CONNECTION_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "57P01",
  "57P02",
  "57P03",
  "53300",
]);

function isConnectionError(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || depth > 5) return false;
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code === "string" && (CONNECTION_CODES.has(code) || code.startsWith("08"))) return true;
  // Diese wirft der Treiber ohne Fehlercode.
  if (/^(Connection terminated|timeout expired|timeout exceeded)/i.test(error.message)) return true;
  if (error instanceof AggregateError && error.errors.some((inner) => isConnectionError(inner, depth + 1))) {
    return true;
  }
  return isConnectionError(error.cause, depth + 1);
}

/**
 * Bringt die Datenbank beim Serverstart auf Stand. Wirft nie.
 *
 * Ist sie nur noch nicht erreichbar, geht es im Hintergrund weiter, bis sie
 * antwortet. Scheitert die Migration selbst, wäre jeder weitere Versuch
 * derselbe Fehler: dann bleibt es bei "gescheitert", bis jemand eingreift.
 */
export async function prepareDatabase(retryMs = FIRST_RETRY_MS): Promise<void> {
  shared.__dopDatabase = "läuft";
  try {
    await bootstrapDatabase();
    shared.__dopDatabase = "bereit";
    if (retryMs > FIRST_RETRY_MS) console.log("Datenbank wieder erreichbar und auf Stand.");
  } catch (error) {
    if (isConnectionError(error)) {
      console.error(
        `Datenbank nicht erreichbar, nächster Versuch in ${retryMs / 1000} Sekunden:`,
        error,
      );
      setTimeout(() => void prepareDatabase(Math.min(retryMs * 2, MAX_RETRY_MS)), retryMs);
      return;
    }
    shared.__dopDatabase = "gescheitert";
    console.error(
      "DATENBANK NICHT BEREIT — Migration oder Einrichtung gescheitert, kein weiterer Versuch. " +
        "/api/health meldet 503, bis der Fehler behoben und die Anwendung neu gestartet ist:",
      error,
    );
  }
}

export async function databaseStatus(): Promise<DatabaseStatus> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Zeitlimit")), PING_TIMEOUT_MS);
    });
    await Promise.race([pingDatabase(), timeout]);
  } catch {
    return "nicht erreichbar";
  } finally {
    clearTimeout(timer);
  }
  return shared.__dopDatabase === "bereit" ? "ok" : "nicht bereit";
}
