import { databaseStatus } from "@/lib/db/readiness";
import { currentProblems } from "@/lib/monitoring";

export const dynamic = "force-dynamic";

/**
 * Für einen externen Monitor (z. B. UptimeRobot): 200, solange Datenbank,
 * Mailversand und Cron-Läufe arbeiten, sonst 503. Anders als /api/health,
 * das nur die Datenbank prüft und Docker als Lebenszeichen dient — ein
 * hängender Cron soll den Container nicht als krank markieren.
 *
 * Sagt nur, dass etwas klemmt, nicht was: die Adresse ist öffentlich, und
 * wer angreift, soll nicht mitlesen können, wann etwa der Mailversand steht.
 * Einzelheiten stehen in der Team-Übersicht.
 */
export async function GET() {
  try {
    if ((await databaseStatus()) === "ok" && (await currentProblems()).length === 0) {
      return Response.json({ status: "ok" });
    }
  } catch {
    // Fällt unten durch: nicht prüfbar ist auch gestört.
  }
  return Response.json({ status: "gestört" }, { status: 503 });
}
