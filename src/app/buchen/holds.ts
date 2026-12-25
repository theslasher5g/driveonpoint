import "server-only";
import { and, count, eq, gt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { bookings, lessonTypes } from "@/lib/db/schema";
import { site } from "@/lib/site";

/**
 * Obergrenzen für unbestätigte Buchungen. Sie halten den Platz eine Stunde
 * frei, ohne dass jemand eine Mailadresse nachgewiesen hat — ohne Grenze
 * liesse sich der ganze Kalender damit zustellen.
 */

/** Höchstens so viele Fahrstunden auf einmal — genug für "heute 8, 9 und 10 Uhr"
 * oder verteilt auf mehrere Tage. Gleich wie MAX_SELECTED in fahrstunde-slot-selector. */
export const MAX_TERMINE = 6;

/** Pro Mailadresse: genau eine volle Auswahl. Bestätigt sie jemand, geht sofort die nächste. */
const PER_ADDRESS = MAX_TERMINE;

/**
 * Insgesamt, getrennt für Fahrstunden und Kurse, damit ein Ansturm auf das
 * eine das andere nicht mitreisst. Eine Fahrlehrperson gibt acht bis zehn
 * Lektionen am Tag: 40 wären rund vier volle Arbeitstage, alle in derselben
 * Stunde gebucht und keiner davon bestätigt. Auch zwei volle Kurse zugleich
 * bleiben darunter.
 */
const OVERALL = 40;

type Holds = Pick<typeof db, "select">;

async function openHolds(source: Holds, email: string, isCourse: boolean) {
  const open = and(eq(bookings.status, "angefragt"), gt(bookings.confirmExpiresAt, new Date()));
  const [[mine], [all]] = [
    await source
      .select({ total: count() })
      .from(bookings)
      .where(and(open, sql`lower(${bookings.customerEmail}) = ${email}`)),
    await source
      .select({ total: count() })
      .from(bookings)
      .innerJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
      .where(
        and(open, isCourse ? gt(lessonTypes.capacity, 1) : sql`${lessonTypes.capacity} <= 1`),
      ),
  ];
  return { mine: mine.total, all: all.total };
}

export type HoldLimit = { overall: boolean; error: string };

function verdict(holds: { mine: number; all: number }, adding: number): HoldLimit | null {
  if (holds.mine + adding > PER_ADDRESS) {
    return {
      overall: false,
      error: `Mehr als ${PER_ADDRESS} unbestätigte Termine auf einmal gehen nicht. Bestätige zuerst die früheren über den Link in der Mail (schau auch im Spam-Ordner), dann kannst du weitere buchen. Klappt es nicht, ruf uns an: ${site.contact.phone}`,
    };
  }
  if (holds.all + adding > OVERALL) {
    return {
      overall: true,
      error: `Gerade gehen ungewöhnlich viele Buchungen ein, online nehmen wir im Moment keine weiteren an. Ruf uns an, dann tragen wir dich direkt ein: ${site.contact.phone}`,
    };
  }
  return null;
}

/** Schnelle Prüfung vorab, damit im Normalfall gar nichts erst angelegt wird. */
export async function holdLimitBefore(email: string, isCourse: boolean, adding: number) {
  return verdict(await openHolds(db, email, isCourse), adding);
}

/**
 * Verbindliche Prüfung, nachdem die Termine angelegt sind: gleichzeitige
 * Anfragen sehen einander vorher nicht. Unter einer gemeinsamen Sperre zählt
 * eine nach der anderen; wer über der Grenze liegt, nimmt die eigenen
 * Termine wieder zurück.
 */
export async function enforceHoldLimit(
  email: string,
  isCourse: boolean,
  confirmToken: string,
): Promise<HoldLimit | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('offene-anfragen'))`);
    const limit = verdict(await openHolds(tx, email, isCourse), 0);
    if (limit) await tx.delete(bookings).where(pendingWith(confirmToken));
    return limit;
  });
}

/** Die noch unbestätigten Termine einer Anfrage. */
export function pendingWith(confirmToken: string) {
  return and(eq(bookings.confirmToken, confirmToken), eq(bookings.status, "angefragt"));
}
