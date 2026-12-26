import "server-only";
import { and, desc, eq, gt, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { db } from "./db";
import { bookings, lessonTypes, staff } from "./db/schema";

/** So viele offene Beträge stehen einzeln in der Liste. */
export const OPEN_LIMIT = 200;

/**
 * Was noch zu bezahlen ist: erbrachte Termine, dazu verrechenbare Ausfälle
 * (nicht erschienen, kurzfristig von der Kundschaft abgesagt), solange sie
 * niemand erlassen hat. Dieselben Regeln wie "chargeable" in accounting.ts.
 */
export function owesPayment(now: Date = new Date()) {
  return and(
    isNull(bookings.paidAt),
    gt(bookings.priceRappen, 0),
    lte(bookings.startsAt, now),
    ne(bookings.status, "angefragt"),
    or(
      and(ne(bookings.status, "abgesagt"), or(isNull(bookings.noShowAt), isNull(bookings.chargeWaivedAt))),
      and(
        eq(bookings.status, "abgesagt"),
        isNull(bookings.chargeWaivedAt),
        sql`${bookings.cancelledBy} is distinct from 'fahrschule'`,
        sql`${bookings.movedBy} is distinct from 'fahrschule'`,
        sql`${bookings.cancelledAt} > ${bookings.startsAt} - interval '24 hours'`,
      ),
    ),
  );
}

export async function openPayments(options: { staffId?: string } = {}) {
  const filter = and(owesPayment(), options.staffId ? eq(bookings.staffId, options.staffId) : undefined);
  const [rows, [sum]] = await Promise.all([
    db
      .select({
        id: bookings.id,
        reference: bookings.reference,
        startsAt: bookings.startsAt,
        status: bookings.status,
        noShowAt: bookings.noShowAt,
        customerName: bookings.customerName,
        customerPhone: bookings.customerPhone,
        purgeAfter: bookings.purgeAfter,
        priceRappen: bookings.priceRappen,
        lessonName: lessonTypes.name,
        staffName: staff.name,
      })
      .from(bookings)
      .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
      .leftJoin(staff, eq(staff.id, bookings.staffId))
      .where(filter)
      .orderBy(desc(bookings.startsAt))
      .limit(OPEN_LIMIT),
    db
      .select({
        count: sql<number>`count(*)::int`,
        rappen: sql<number>`coalesce(sum(${bookings.priceRappen}), 0)::int`,
      })
      .from(bookings)
      .where(filter),
  ]);
  return { rows, count: sum.count, rappen: sum.rappen };
}

/** Offene Beträge vor einem Zeitpunkt, für das Abhaken alter Termine. */
export function owedBefore(before: Date) {
  return and(owesPayment(), lt(bookings.startsAt, before));
}
