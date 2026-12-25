import { markError, markOk } from "@/lib/checks";
import { isAuthorizedCron } from "@/lib/cron-auth";
import { alertOfferingGaps } from "@/lib/offering-gaps";
import { deleteExpiredRequests, sendCourseDayReminders, sendDueReminders } from "@/lib/reminders";
import { pruneWaitlist } from "@/lib/waitlist";

export const dynamic = "force-dynamic";

/**
 * Stündlicher Lauf: verschickt die Erinnerungen vor dem Termin, löscht
 * Online-Buchungen, die nie per Mail bestätigt wurden, und Wartelisten
 * vergangener Kurse. Meldet ausserdem Angebote, die online gerade nicht
 * buchbar sind (ausgebucht oder ohne Zeiten).
 *
 * Wird von einem Cron-Eintrag auf dem Server aufgerufen (deploy/stuendlich.sh).
 * Die Schritte laufen unabhängig: scheitert einer, laufen die anderen
 * trotzdem; gemeldet wird der Lauf dann als fehlgeschlagen.
 */
export async function POST(request: Request) {
  if (!isAuthorizedCron(request)) {
    return new Response("Nicht berechtigt", { status: 401 });
  }

  const [reminders, courseDays, expired, waitlist] = await Promise.allSettled([
    sendDueReminders(),
    sendCourseDayReminders(),
    deleteExpiredRequests(),
    pruneWaitlist(),
  ]);
  // Danach, nicht parallel: verfallene Anfragen geben Plätze frei, die hier
  // schon wieder als buchbar zählen sollen.
  const [gaps] = await Promise.allSettled([alertOfferingGaps()]);

  const failed = [reminders, courseDays, expired, waitlist, gaps].filter((outcome) => outcome.status === "rejected");
  for (const outcome of failed) console.error("Stündlicher Lauf:", outcome.reason);

  const ok = failed.length === 0;
  if (ok) {
    await markOk("stuendlich");
  } else {
    await markError("stuendlich", failed[0].reason);
  }
  return Response.json(
    {
      status: ok ? "ok" : "fehlgeschlagen",
      erinnerungen: reminders.status === "fulfilled" ? reminders.value : null,
      erinnerungenKurstage: courseDays.status === "fulfilled" ? courseDays.value : null,
      verfalleneAnfragen: expired.status === "fulfilled" ? expired.value : null,
      vergangeneWartelisten: waitlist.status === "fulfilled" ? waitlist.value : null,
      nichtBuchbar: gaps.status === "fulfilled" ? gaps.value : null,
    },
    { status: ok ? 200 : 500 },
  );
}
