import "server-only";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { and, asc, desc, eq, gte, isNull, lt, or, sql } from "drizzle-orm";
import { bookingTimes, occupiesTime } from "./booking";
import { bookingParts, lastEnd } from "./course-parts";
import { db } from "./db";
import { bookings, lessonTypes, staff, waitlistEntries } from "./db/schema";

/** Je Richtung (künftig, vergangen); mehr hilft beim Suchen nicht. */
export const SEARCH_LIMIT = 30;

export type SearchHit = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  startsAt: Date;
  lessonName: string;
  lessonSlug: string | null;
  staffName: string | null;
  reference: string;
  status: string;
  cancelledBy: string | null;
  noShow: boolean;
  over: boolean;
};

/**
 * Suche nach Name, Telefonnummer oder Referenz. Mehrere Wörter müssen alle
 * vorkommen, die Reihenfolge ist egal ("Meier Lena" findet "Lena Meier").
 * Null, wenn zu wenig eingegeben ist, um sinnvoll zu suchen.
 */
export async function searchCustomers(
  query: string,
  /** Nur Termine dieser Person; ohne Angabe alle. */
  onlyStaffId?: string,
): Promise<{
  upcoming: SearchHit[];
  past: SearchHit[];
  waiting: { id: string; name: string; phone: string; startsAt: Date; lessonName: string }[];
} | null> {
  const name = matches(bookings.customerName, bookings.customerPhone, query, bookings.reference);
  if (!name) return null;
  const now = new Date();

  const search = (future: boolean) =>
    db
      .select({
        id: bookings.id,
        name: bookings.customerName,
        phone: bookings.customerPhone,
        email: bookings.customerEmail,
        ...bookingTimes,
        lessonName: lessonTypes.name,
        lessonSlug: lessonTypes.slug,
        staffName: staff.name,
        reference: bookings.reference,
        status: bookings.status,
        cancelledBy: bookings.cancelledBy,
        noShowAt: bookings.noShowAt,
      })
      .from(bookings)
      .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
      .leftJoin(staff, eq(staff.id, bookings.staffId))
      .where(
        and(
          isNull(bookings.anonymisedAt),
          // Verfallene Anfragen (nie per Mail bestätigt) sind keine Termine.
          or(eq(bookings.status, "abgesagt"), occupiesTime(now)),
          future ? gte(bookings.startsAt, now) : lt(bookings.startsAt, now),
          onlyStaffId ? eq(bookings.staffId, onlyStaffId) : undefined,
          name,
        ),
      )
      .orderBy(future ? asc(bookings.startsAt) : desc(bookings.startsAt))
      .limit(SEARCH_LIMIT)
      .then((rows) =>
        rows.map(
          (row): SearchHit => ({
            id: row.id,
            name: row.name ?? "Angaben gelöscht",
            phone: row.phone,
            email: row.email,
            startsAt: row.startsAt,
            lessonName: row.lessonName ?? "Termin",
            lessonSlug: row.lessonSlug,
            staffName: row.staffName,
            reference: row.reference,
            status: row.status,
            cancelledBy: row.cancelledBy,
            noShow: !!row.noShowAt,
            over: lastEnd(bookingParts(row)) <= now,
          }),
        ),
      );

  const [upcoming, past, waiting] = await Promise.all([
    search(true),
    search(false),
    // Wartelisten gehören zu keiner Person; nur wer alle Termine sieht.
    onlyStaffId
      ? []
      : db
          .select({
            id: waitlistEntries.id,
            name: waitlistEntries.name,
            phone: waitlistEntries.phone,
            startsAt: waitlistEntries.startsAt,
            lessonName: lessonTypes.name,
          })
          .from(waitlistEntries)
          .innerJoin(lessonTypes, eq(lessonTypes.id, waitlistEntries.lessonTypeId))
          .where(and(gte(waitlistEntries.startsAt, now), matches(waitlistEntries.name, waitlistEntries.phone, query) ?? undefined))
          .orderBy(asc(waitlistEntries.startsAt))
          .limit(SEARCH_LIMIT),
  ]);
  return { upcoming, past, waiting };
}

function matches(name: AnyPgColumn, phone: AnyPgColumn, query: string, reference?: typeof bookings.reference) {
  const text = query.trim().toLowerCase();
  // Eine Nummer, so wie sie jemand ansagt oder das Telefon sie anzeigt:
  // "079 123 …", "+41 79 …", "0041 …" — verglichen wird ohne Vorwahl.
  if (/^[\d\s+()/.'-]+$/.test(text)) {
    const digits = text
      // "+41 (0)79 …" und "+41 079 …": gespeichert ist ohne diese Null.
      .replace(/\(\s*0\s*\)/, "")
      .replace(/\D/g, "")
      .replace(/^(0041|41(?=0?\d{9}$))/, "")
      .replace(/^0/, "");
    if (digits.length < 3) return null;
    return sql`regexp_replace(${phone}, '\\D', '', 'g') like ${`%${digits}%`}`;
  }
  const words = text.split(/\s+/).filter(Boolean).slice(0, 5);
  if (words.join("").length < 2) return null;
  const all = and(...words.map((word) => sql`lower(${name}) like ${`%${escapeLike(word)}%`}`));
  return reference && words.length === 1 ? or(all, sql`lower(${reference}) = ${words[0]}`) : all;
}

/** % und _ sind in LIKE Platzhalter; eingetippt sollen sie sich selbst meinen. */
const escapeLike = (word: string) => word.replace(/[\\%_]/g, "\\$&");
