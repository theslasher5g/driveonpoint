/**
 * Läuft einmal beim Start des Servers, bevor die erste Anfrage bedient wird.
 *
 * Prüft die Umgebung und bringt die Datenbank auf Stand. Damit genügt zum
 * Aufschalten ein einziger Befehl — und ein fehlendes Geheimnis fällt beim
 * Hochfahren auf, nicht erst, wenn jemand ein Formular abschickt.
 *
 * Die Prüfung auf NEXT_RUNTIME muss als umschliessende Bedingung geschrieben
 * sein, nicht als vorzeitiges Verlassen der Funktion: Next übersetzt diese
 * Datei auch für die Edge-Laufzeit, und nur so lässt der Bundler den
 * Datenbankzweig dort weg. Sonst scheitert der Bau daran, dass „fs“ in der
 * Edge-Laufzeit nicht existiert.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Beim Bauen gibt es weder Geheimnisse noch Datenbank.
    if (process.env.NEXT_PHASE === "phase-production-build") return;

    // Zuerst: ab hier landen keine Kundendaten mehr im Protokoll.
    const { installSafeConsole } = await import("./lib/log");
    installSafeConsole();

    const { assertEnvironment } = await import("./lib/env");
    assertEnvironment();

    // Beendet den Prozess auch bei einem Fehler nicht: eine Neustartschleife
    // hilft niemandem. Den Zustand meldet /api/health.
    const { prepareDatabase } = await import("./lib/db/readiness");
    await prepareDatabase();

    // Meldet per Mail, wenn Mailversand oder Cron-Läufe stillstehen.
    const { startWatchdog } = await import("./lib/monitoring");
    startWatchdog();
  }
}
