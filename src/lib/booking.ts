import "server-only";
import { randomBytes } from "node:crypto";
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, or } from "drizzle-orm";
import { db } from "./db";
import {
  availabilityExceptions,
  availabilityRules,
  bookings,
  lessonTypes,
  pricePackages,
  promotions,
  staff,
  staffLessonTypes,
  type LessonType,
  type PricePackage,
  type Promotion,
} from "./db/schema";
import {
  ruleAppliesOn,
  SECOND_DAY_MAX_OFFSET,
  secondPartOf,
  type SecondPart,
} from "./availability-rules";
import { courseWindows } from "./course-dates";
import { COURSE_HORIZON_DAYS } from "./course-horizon";
import { subtract, type Interval } from "./intervals";
import { lockStaff, type Executor, type Tx } from "./staff-lock";
import {
  addDays,
  fromMinutes,
  isCalendarDay,
  minutesSinceMidnight,
  todayInZurich,
  zurichDay,
  zurichTime,
  zurichToInstant,
  zurichWeekday,
} from "./time";

/** So weit im Voraus lässt sich online buchen — die Buchungsseite zeigt genau
 * diesen Zeitraum, und die Buchung selbst nimmt nichts ausserhalb an. */
export const BOOKING_HORIZON_DAYS = 28;

/**
 * So lange hält eine Online-Buchung den Platz frei, bis sie über den Link in
 * der Mail bestätigt ist. Lang genug, um die Mail auch mit etwas Verzögerung
 * zu bekommen, kurz genug, dass ein nie bestätigter Termin nicht den halben
 * Tag blockiert.
 */
export const CONFIRM_WINDOW_MINUTES = 60;

/**
 * Belegt der Termin die Zeit? Abgesagte nicht, unbestätigte nur, solange
 * ihre Frist läuft — plus ein paar Minuten Luft. Ohne sie könnte ein Klick
 * auf "bestätigen" in der letzten Sekunde der Frist gleichzeitig mit einer
 * neuen Buchung durchgehen, die die Anfrage schon als verfallen sieht: zwei
 * Termine auf demselben Platz. Bestätigen lässt sich nur innerhalb der
 * Frist, freigegeben wird erst danach.
 */
const RELEASE_GRACE_MS = 5 * 60_000;

export function occupiesTime(now: Date = new Date()) {
  return and(
    ne(bookings.status, "abgesagt"),
    or(
      ne(bookings.status, "angefragt"),
      gt(bookings.confirmExpiresAt, new Date(now.getTime() - RELEASE_GRACE_MS)),
    ),
  );
}

/** Nur verbindliche Termine — für Übersichten, Feeds und die Buchhaltung. */
export function isConfirmed() {
  return and(ne(bookings.status, "abgesagt"), ne(bookings.status, "angefragt"));
}

/**
 * Kostet eine Absage der Kundschaft zu diesem Zeitpunkt etwas? Laut AGB ab
 * 24 Stunden vor Beginn — ausser die Fahrschule hat den Termin verschoben:
 * der neuen Zeit hat die Kundschaft nie zugestimmt, absagen ist dann immer
 * kostenlos.
 */
export function cancellationIsChargeable(
  booking: { startsAt: Date; movedBy: string | null },
  at: Date = new Date(),
): boolean {
  if (booking.movedBy === "fahrschule") return false;
  return at.getTime() > booking.startsAt.getTime() - 24 * 60 * 60 * 1000;
}

/** Wie viele Tage voraus online buchbar: Kurse ein Jahr, sonst 4 Wochen. */
export function horizonDays(lessonType: { capacity: number }): number {
  return lessonType.capacity > 1 ? COURSE_HORIZON_DAYS : BOOKING_HORIZON_DAYS;
}

/**
 * Liegt der Tag im online buchbaren Zeitraum dieses Angebots ab heute? Ein
 * Datum, das es nicht gibt (30. Februar), nie.
 */
export function withinBookingHorizon(day: string, lessonType: { capacity: number }): boolean {
  if (!isCalendarDay(day)) return false;
  const today = todayInZurich();
  return day >= today && day < addDays(today, horizonDays(lessonType));
}

export type Slot = {
  day: string;
  time: string;
  startsAt: Date;
  endsAt: Date;
  /** Wer diesen Termin übernehmen kann. Mehrere bedeutet: freie Wahl. */
  staffIds: string[];
  seatsLeft: number;
  /** 2. Kurstag bei Kursen über zwei Tage. */
  second: SlotPart | null;
};

export type SlotPart = { day: string; time: string; endTime: string; startsAt: Date; endsAt: Date };

export async function listLessonTypes(): Promise<LessonType[]> {
  return db
    .select()
    .from(lessonTypes)
    .where(eq(lessonTypes.active, true))
    .orderBy(asc(lessonTypes.sortOrder), asc(lessonTypes.name));
}

export async function lessonTypeBySlug(slug: string): Promise<LessonType | null> {
  const [row] = await db.select().from(lessonTypes).where(eq(lessonTypes.slug, slug)).limit(1);
  return row ?? null;
}

export async function listPackages(): Promise<PricePackage[]> {
  return db
    .select()
    .from(pricePackages)
    .where(eq(pricePackages.active, true))
    .orderBy(asc(pricePackages.sortOrder), asc(pricePackages.priceRappen));
}

export async function activePromotions(): Promise<Promotion[]> {
  const today = todayInZurich();
  return db
    .select()
    .from(promotions)
    .where(
      and(
        eq(promotions.active, true),
        lte(promotions.startsOn, today),
        gte(promotions.endsOn, today),
      ),
    )
    .orderBy(asc(promotions.endsOn));
}

export type PricedLesson = {
  lessonType: LessonType;
  finalRappen: number;
  promotion: Promotion | null;
};

/** Wendet die beste passende Aktion an. Nie unter null. */
export function applyPromotions(
  lessonType: LessonType,
  available: Promotion[],
): PricedLesson {
  const relevant = available.filter(
    (p) => p.lessonTypeId === null || p.lessonTypeId === lessonType.id,
  );

  let best: Promotion | null = null;
  let bestPrice = lessonType.priceRappen;

  for (const promotion of relevant) {
    const reduced =
      promotion.percentOff != null
        ? Math.round(lessonType.priceRappen * (1 - promotion.percentOff / 100))
        : lessonType.priceRappen - (promotion.amountOffRappen ?? 0);

    const clamped = Math.max(0, reduced);
    if (clamped < bestPrice) {
      bestPrice = clamped;
      best = promotion;
    }
  }

  return { lessonType, finalRappen: bestPrice, promotion: best };
}

type StaffDayPlan = Map<string, Interval[]>;

/**
 * Freie Termine für eine Lektionsart.
 *
 * Verfügbarkeit entsteht aus dem Wochenraster der Mitarbeitenden, ergänzt um
 * einzelne Zusatzblöcke und abzüglich Abwesenheiten und bereits vergebener
 * Termine. Die Vorlaufzeit der Lektionsart schneidet zu kurzfristige Termine weg.
 */
export async function findSlots(options: {
  lessonType: LessonType;
  fromDay?: string;
  days?: number;
  staffId?: string;
  /** Beim Verschieben: der eigene, bereits belegte Termin zählt nicht als Sperre. */
  excludeBookingId?: string;
  /**
   * Die Vorlaufzeit schützt vor kurzfristigen Online-Buchungen. Trägt das
   * Team selbst ein (Anruf am Morgen für den Nachmittag), entscheidet die
   * Fahrlehrperson — dann gilt nur noch: nicht in der Vergangenheit.
   */
  ignoreLeadTime?: boolean;
  /**
   * Aufhören, sobald so viele Termine gefunden sind (ganze Tage). Für "der
   * nächste freie Termin" oder die nächsten paar Kurstermine muss nicht ein
   * ganzes Jahr durchgerechnet werden — die Seiten sind öffentlich.
   */
  enough?: number;
  /**
   * Nur diesen Beginn prüfen, bei Einzellektionen auch ausserhalb des
   * angezeigten Rasters. Für die letzte Kontrolle vor dem Speichern.
   */
  onlyAt?: Date;
  /** In einer Transaktion: deren Verbindung statt einer weiteren. */
  executor?: Executor;
}): Promise<Slot[]> {
  return mergeByStart(await collectSlots(options));
}

/** Wie findSlots, aber ein Eintrag pro Person — für das Zählen der Plätze. */
async function collectSlots(options: Parameters<typeof findSlots>[0]): Promise<Slot[]> {
  const { lessonType } = options;
  const executor = options.executor ?? db;
  const fromDay = options.fromDay ?? todayInZurich();
  // Kurse sind bis ein Jahr voraus buchbar (course-horizon.ts).
  const days = Math.min(options.days ?? 21, COURSE_HORIZON_DAYS);
  const untilDay = addDays(fromDay, days);
  const reachDay = addDays(untilDay, SECOND_DAY_MAX_OFFSET);

  const eligible = await executor
    .select({ id: staff.id })
    .from(staff)
    .innerJoin(staffLessonTypes, eq(staffLessonTypes.staffId, staff.id))
    .where(
      and(
        eq(staff.active, true),
        eq(staffLessonTypes.lessonTypeId, lessonType.id),
        options.staffId ? eq(staff.id, options.staffId) : undefined,
      ),
    );

  const staffIds = eligible.map((row) => row.id);
  if (staffIds.length === 0) return [];

  const [rules, exceptions, taken, otherCourseDates] = await Promise.all([
    executor
      .select()
      .from(availabilityRules)
      .where(
        and(
          inArray(availabilityRules.staffId, staffIds),
          eq(availabilityRules.lessonTypeId, lessonType.id),
          or(isNull(availabilityRules.validFrom), lte(availabilityRules.validFrom, untilDay)),
          or(isNull(availabilityRules.validUntil), gte(availabilityRules.validUntil, fromDay)),
        ),
      ),
    executor
      .select()
      .from(availabilityExceptions)
      .where(
        and(
          inArray(availabilityExceptions.staffId, staffIds),
          or(
            isNull(availabilityExceptions.lessonTypeId),
            eq(availabilityExceptions.lessonTypeId, lessonType.id),
          ),
          gte(availabilityExceptions.day, fromDay),
          // Bis zum spätesten 2. Kurstag: auch dort darf nichts im Weg sein.
          lte(availabilityExceptions.day, reachDay),
        ),
      ),
    executor
      .select({
        staffId: bookings.staffId,
        startsAt: bookings.startsAt,
        endsAt: bookings.endsAt,
        secondStartsAt: bookings.secondStartsAt,
        secondEndsAt: bookings.secondEndsAt,
        lessonTypeId: bookings.lessonTypeId,
        // Die Pause gehört zum bereits gebuchten Termin, nicht zum gesuchten:
        // nach einer Fahrstunde braucht es die Fahrzeit zum Kursraum auch
        // dann, wenn das gesuchte Angebot selbst ohne Pause auskommt.
        bufferMinutes: lessonTypes.bufferMinutes,
      })
      .from(bookings)
      .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
      .where(
        and(
          inArray(bookings.staffId, staffIds),
          occupiesTime(),
          // Auch Kurse, die vorher beginnen und deren 2. Tag hier liegt.
          gte(bookings.startsAt, zurichToInstant(addDays(fromDay, -SECOND_DAY_MAX_OFFSET), "00:00")),
          lte(bookings.startsAt, zurichToInstant(reachDay, "23:59")),
          options.excludeBookingId ? ne(bookings.id, options.excludeBookingId) : undefined,
        ),
      ),
    // Geplante Kurstermine anderer Kurse (einzelne Daten und Serien): die
    // Person steht dann im Kursraum, auch wenn sich noch niemand angemeldet
    // hat. Vorher liess sich in diese Zeit eine Fahrstunde buchen, und der
    // Kurstermin verschwand danach stillschweigend aus der Buchung.
    courseWindows(
      {
        fromDay: addDays(fromDay, -SECOND_DAY_MAX_OFFSET),
        untilDay: reachDay,
        excludeLessonTypeId: lessonType.id,
        staffIds,
      },
      executor,
    ),
  ]);

  const isGroupCourse = lessonType.capacity > 1;
  const earliest = new Date(
    Date.now() + (options.ignoreLeadTime ? 0 : lessonType.leadTimeHours * 60 * 60 * 1000),
  );
  const result: Slot[] = [];
  const onlyAt = options.onlyAt
    ? { day: zurichDay(options.onlyAt), start: minutesSinceMidnight(zurichTime(options.onlyAt)) }
    : null;

  // Jede Buchung einmal auf Person, Tag und Minuten umrechnen statt für
  // jeden Tag und jede Person von vorn.
  const occupied = occupiedByStaffDay(taken);
  // Mitanmeldungen gibt es nur bei Kursen; bei Einzellektionen sperrt schon
  // cutsFor jede bestehende Buchung.
  const sameOffering = new Map<string, Taken[]>();
  for (const booking of taken) {
    if (!isGroupCourse || !booking.staffId || booking.lessonTypeId !== lessonType.id) continue;
    const list = sameOffering.get(booking.staffId);
    if (list) list.push(booking);
    else sameOffering.set(booking.staffId, [booking]);
  }

  // Ausgefallene Termine einer Kursserie: sie nehmen nur den Serientermin
  // selbst weg, wie in courseWindows. Als Sperre der Person gezählt blieb
  // auch jeder Ersatztermin unbuchbar, der sich mit ihnen überschnitt.
  const cancelledSessions = new Set(
    exceptions
      .filter((exception) => exception.cancelledSession)
      .map((exception) => `${exception.staffId}|${exception.day}|${exception.startTime.slice(0, 5)}`),
  );

  /**
   * Alles, was die Person an einem Tag schon belegt: Abwesenheiten,
   * Buchungen (auch 2. Kurstage) samt Pause und geplante Kurstermine anderer
   * Kurse. Für Kurse ohne die Mitanmeldungen zum selben Kurs — die teilen
   * sich den Termin und zählen in pushSlot als Plätze.
   */
  const cutsFor = (id: string, day: string): Interval[] => {
    const cuts: Interval[] = [];
    for (const exception of exceptions) {
      if (exception.day !== day || exception.staffId !== id || exception.available) continue;
      if (exception.cancelledSession) continue;
      cuts.push({
        start: minutesSinceMidnight(exception.startTime),
        end: minutesSinceMidnight(exception.endTime),
      });
    }
    // Ein Termin eines anderen Angebots blockiert die Person, sonst stünde
    // sie zur selben Zeit im Kursraum und im Auto.
    for (const booking of occupied.get(`${id}|${day}`) ?? []) {
      // Anmeldungen zu genau diesem Kurs sind die Mitfahrenden, die keinen
      // zweiten Block belegen. Ihre Plätze zählt pushSlot.
      if (isGroupCourse && booking.lessonTypeId === lessonType.id) continue;
      // Die grössere der beiden Pausen gewinnt: die des bestehenden Termins
      // und die des gesuchten Angebots.
      const pause = Math.max(lessonType.bufferMinutes, booking.bufferMinutes);
      cuts.push({ start: booking.start - pause, end: booking.end + pause });
    }
    for (const course of otherCourseDates) {
      if (course.staffId !== id) continue;
      const pause = Math.max(lessonType.bufferMinutes, course.bufferMinutes);
      for (const part of [
        { day: course.day, startTime: course.startTime, endTime: course.endTime },
        course.second,
      ]) {
        if (!part || part.day !== day) continue;
        cuts.push({
          start: minutesSinceMidnight(part.startTime) - pause,
          end: minutesSinceMidnight(part.endTime) + pause,
        });
      }
    }
    return cuts;
  };
  const isFree = (cuts: Interval[], start: number, end: number) =>
    !cuts.some((cut) => cut.start < end && cut.end > start);

  // Verschiedene Startzeiten bisher, für den frühen Abbruch (enough).
  const starts = new Set<number>();
  let counted = 0;
  for (let offset = 0; offset < days; offset += 1) {
    // Tage laufen aufsteigend: sind genug Termine beisammen, kommt kein
    // früherer mehr dazu. Nur die seit gestern neuen Einträge ansehen.
    if (options.enough) {
      for (; counted < result.length; counted += 1) starts.add(result[counted].startsAt.getTime());
      if (starts.size >= options.enough) break;
    }
    const day = addDays(fromDay, offset);
    const weekday = zurichWeekday(day);

    // Kurse: jeder Kurstermin ist ein fester Block, eingetragen als Datum
    // oder Serie, auf Wunsch mit 2. Kurstag. Er beginnt, wann er
    // eingetragen ist — vorher begann er am Anfang des freien Rests, und
    // Absagen, Verschieben und Warteliste fanden ihn dann nicht mehr.
    if (isGroupCourse) {
      const sessions: { staffId: string; start: string; end: string; second: SecondPart | null }[] = [];
      // Einzelne Daten zuerst: gibt es zum selben Beginn beides, gilt das
      // ausdrücklich eingetragene Datum, wie in courseWindows.
      for (const exception of exceptions) {
        // Ein alter Eintrag "zusätzlich frei für alle Angebote" erzeugt
        // keinen Kurstermin.
        if (exception.day !== day || !exception.available || exception.lessonTypeId !== lessonType.id) continue;
        sessions.push({
          staffId: exception.staffId,
          start: exception.startTime,
          end: exception.endTime,
          second: secondPartOf(exception, day),
        });
      }
      for (const rule of rules) {
        if (!ruleAppliesOn(rule, day, weekday)) continue;
        if (cancelledSessions.has(`${rule.staffId}|${day}|${rule.startTime.slice(0, 5)}`)) continue;
        sessions.push({ staffId: rule.staffId, start: rule.startTime, end: rule.endTime, second: secondPartOf(rule, day) });
      }
      // Derselbe Kurstermin zweimal eingetragen zählt einmal, sonst
      // verdoppelten sich die freien Plätze in der Anzeige.
      const seen = new Set<string>();
      for (const session of sessions) {
        const start = minutesSinceMidnight(session.start);
        if (onlyAt && (onlyAt.day !== day || onlyAt.start !== start)) continue;
        const key = `${session.staffId}|${start}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const end = minutesSinceMidnight(session.end);
        if (!isFree(cutsFor(session.staffId, day), start, end)) continue;
        // Der 2. Kurstag muss ebenso frei sein.
        const second = session.second;
        if (
          second &&
          !isFree(
            cutsFor(session.staffId, second.day),
            minutesSinceMidnight(second.startTime),
            minutesSinceMidnight(second.endTime),
          )
        ) {
          continue;
        }
        pushSlot(result, day, start, lessonType, session.staffId, sameOffering, earliest, end, second);
      }
      continue;
    }

    const plan: StaffDayPlan = new Map();
    for (const id of staffIds) plan.set(id, []);

    for (const rule of rules) {
      if (!ruleAppliesOn(rule, day, weekday)) continue;
      plan.get(rule.staffId)?.push({
        start: minutesSinceMidnight(rule.startTime),
        end: minutesSinceMidnight(rule.endTime),
      });
    }
    for (const exception of exceptions) {
      if (exception.day !== day || !exception.available) continue;
      plan.get(exception.staffId)?.push({
        start: minutesSinceMidnight(exception.startTime),
        end: minutesSinceMidnight(exception.endTime),
      });
    }

    for (const [id, blocks] of plan) {
      if (blocks.length === 0) continue;
      const free = subtract(blocks, cutsFor(id, day));
      const step = lessonType.durationMinutes + lessonType.bufferMinutes;
      for (const window of free) {
        if (onlyAt) {
          const fits = onlyAt.start >= window.start && onlyAt.start + lessonType.durationMinutes <= window.end;
          if (onlyAt.day === day && fits) {
            pushSlot(result, day, onlyAt.start, lessonType, id, sameOffering, earliest);
          }
          continue;
        }
        for (
          let start = window.start;
          start + lessonType.durationMinutes <= window.end;
          start += step
        ) {
          pushSlot(result, day, start, lessonType, id, sameOffering, earliest);
        }
      }
    }
  }

  return result;
}

/** Eine bestehende Buchung, wie die Terminsuche sie braucht. */
type Taken = {
  staffId: string | null;
  startsAt: Date;
  endsAt: Date;
  secondStartsAt: Date | null;
  secondEndsAt: Date | null;
  lessonTypeId: string | null;
  bufferMinutes: number | null;
};

type Occupied = Interval & { lessonTypeId: string | null; bufferMinutes: number };

/** Belegte Zeiten je Person und Tag ("id|2027-03-01"), noch ohne Pause. */
function occupiedByStaffDay(taken: Taken[]): Map<string, Occupied[]> {
  const byKey = new Map<string, Occupied[]>();
  for (const booking of taken) {
    const parts: [Date, Date][] = [[booking.startsAt, booking.endsAt]];
    // Der 2. Kurstag eines Kurses belegt die Person ebenso.
    if (booking.secondStartsAt && booking.secondEndsAt) {
      parts.push([booking.secondStartsAt, booking.secondEndsAt]);
    }
    for (const [from, to] of parts) {
      const key = `${booking.staffId}|${zurichDay(from)}`;
      const entry = {
        start: minutesSinceMidnight(zurichTime(from)),
        end: minutesSinceMidnight(zurichTime(to)),
        lessonTypeId: booking.lessonTypeId,
        bufferMinutes: booking.bufferMinutes ?? 0,
      };
      const list = byKey.get(key);
      if (list) list.push(entry);
      else byKey.set(key, [entry]);
    }
  }
  return byKey;
}

function pushSlot(
  into: Slot[],
  day: string,
  startMinutes: number,
  lessonType: LessonType,
  staffId: string,
  /** Kurse: Anmeldungen zum selben Angebot, je Person. */
  sameOfferingByStaff: Map<string, Taken[]>,
  earliest: Date,
  /** Kurse: Ende des eingetragenen Kurstermins statt der festen Dauer. */
  endMinutes?: number,
  second: SecondPart | null = null,
): void {
  const time = fromMinutes(startMinutes);
  const startsAt = zurichToInstant(day, time);
  if (startsAt < earliest) return;

  // Ein Kurs dauert, wie er eingetragen ist: der Nothelfer mal einen ganzen
  // Tag, mal zwei halbe. Einzellektionen haben ihre feste Dauer.
  const endsAt =
    endMinutes !== undefined
      ? zurichToInstant(day, fromMinutes(endMinutes))
      : new Date(startsAt.getTime() + lessonType.durationMinutes * 60_000);

  const sameOffering = sameOfferingByStaff.get(staffId) ?? [];

  // Ein Kurs desselben Angebots zu einer anderen Zeit ist kein belegter Platz,
  // sondern ein überschneidender Termin — etwa ein zweiter VKU am selben Abend.
  // Beide Kurstage auf beiden Seiten: der 2. Abend eines Montagskurses fällt
  // sonst unbemerkt auf den 1. Abend eines Mittwochskurses. Angezeigt wurde
  // der dann als frei, und die Buchung scheiterte mit "eben vergeben"
  // (clashesInLock prüft beide Kurstage).
  const ownParts: [Date, Date][] = [[startsAt, endsAt]];
  if (second) {
    ownParts.push([zurichToInstant(second.day, second.startTime), zurichToInstant(second.day, second.endTime)]);
  }
  const collides = sameOffering.some((b) => {
    if (b.startsAt.getTime() === startsAt.getTime()) return false;
    const theirs: [Date, Date][] = [[b.startsAt, b.endsAt]];
    if (b.secondStartsAt && b.secondEndsAt) theirs.push([b.secondStartsAt, b.secondEndsAt]);
    return theirs.some(([from, to]) => ownParts.some(([ownFrom, ownTo]) => from < ownTo && to > ownFrom));
  });
  if (collides) return;

  const alreadyBooked = sameOffering.filter(
    (b) => b.startsAt.getTime() === startsAt.getTime(),
  ).length;

  const seatsLeft = lessonType.capacity - alreadyBooked;
  if (seatsLeft <= 0) return;

  into.push({
    day,
    time,
    startsAt,
    endsAt,
    staffIds: [staffId],
    seatsLeft,
    second: second
      ? {
          day: second.day,
          time: second.startTime,
          endTime: second.endTime,
          startsAt: zurichToInstant(second.day, second.startTime),
          endsAt: zurichToInstant(second.day, second.endTime),
        }
      : null,
  });
}

/** Dauert der Termin gleich lang und hat er denselben 2. Kurstag? */
function sameShape(
  a: { endsAt: Date; second?: { startsAt: Date; endsAt: Date } | null },
  b: { endsAt: Date; second?: { startsAt: Date; endsAt: Date } | null },
): boolean {
  return (
    a.endsAt.getTime() === b.endsAt.getTime() &&
    a.second?.startsAt.getTime() === b.second?.startsAt.getTime() &&
    a.second?.endsAt.getTime() === b.second?.endsAt.getTime()
  );
}

/**
 * Gleiche Startzeit bei mehreren Personen zu einem Eintrag zusammenfassen.
 *
 * Nur, wenn der Termin bei beiden derselbe ist: geben zwei Personen zur
 * selben Zeit einen Kurs mit verschiedenem Ende oder 2. Kurstag, bekäme die
 * Kundschaft sonst die Zeiten der einen und den Platz bei der anderen.
 * Gewählt wird ein Termin über Tag und Beginn, darum steht zu jedem Beginn
 * nur einer: zuerst der mit dem früheren Schluss, danach der andere. Die
 * feste Reihenfolge sorgt dafür, dass beim Absenden derselbe gilt wie in
 * der Anzeige.
 */
function mergeByStart(slots: Slot[]): Slot[] {
  const byKey = new Map<string, Slot>();
  const lastEnd = (slot: Slot) => (slot.second?.endsAt ?? slot.endsAt).getTime();
  const sorted = [...slots].sort(
    (a, b) =>
      a.startsAt.getTime() - b.startsAt.getTime() ||
      lastEnd(a) - lastEnd(b) ||
      a.endsAt.getTime() - b.endsAt.getTime(),
  );

  for (const slot of sorted) {
    const key = `${slot.day}T${slot.time}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...slot, staffIds: [...slot.staffIds] });
    } else if (sameShape(existing, slot)) {
      for (const id of slot.staffIds) {
        if (!existing.staffIds.includes(id)) existing.staffIds.push(id);
      }
      existing.seatsLeft += slot.seatsLeft;
    }
  }

  return [...byKey.values()];
}

/**
 * Freie Plätze eines Kurstermins über alle Personen, die ihn geben — ohne
 * Vorlaufzeit, weil auch kurzfristig ein Platz frei werden kann. Null auch
 * dann, wenn es den Kurstermin nicht mehr gibt.
 */
export async function freeSeatsAt(lessonType: LessonType, startsAt: Date): Promise<number> {
  const slots = await collectSlots({
    lessonType,
    fromDay: zurichDay(startsAt),
    days: 1,
    onlyAt: startsAt,
    ignoreLeadTime: true,
  });
  return slots.reduce((sum, slot) => sum + slot.seatsLeft, 0);
}

/** Für den Aufmacher der Startseite: der nächste freie Termin überhaupt. */
export async function nextFreeSlot(): Promise<{ slot: Slot; lessonType: LessonType } | null> {
  const types = await listLessonTypes();
  const firsts = await Promise.all(
    types.map(async (lessonType) => ({
      lessonType,
      slot: (await findSlots({ lessonType, days: 21, enough: 1 }))[0],
    })),
  );
  let best: { slot: Slot; lessonType: LessonType } | null = null;
  for (const { lessonType, slot } of firsts) {
    if (slot && (!best || slot.startsAt < best.slot.startsAt)) best = { slot, lessonType };
  }
  return best;
}

/**
 * Kurzes Kürzel für Mails und Telefon. Sechs Zeichen; ältere Buchungen haben
 * noch vier — bei gut einer Million Möglichkeiten traf ein neues Kürzel mit
 * den Jahren immer öfter ein vergebenes.
 */
export function newReference(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(6);
  let code = "";
  for (const byte of bytes) code += alphabet[byte % alphabet.length];
  return `DOP-${code}`;
}

/** Ist die Buchung nur am schon vergebenen Kürzel gescheitert? */
function isReferenceTaken(error: unknown): boolean {
  // Drizzle verpackt den Fehler der Datenbank, das Original steht in `cause`.
  for (let current = error; current instanceof Error; current = current.cause) {
    const detail = current as Error & { code?: string; constraint?: string };
    if (detail.code === "23505") return detail.constraint === "bookings_reference_unique";
  }
  return false;
}

export function newCancelToken(): string {
  return randomBytes(24).toString("base64url");
}

/** Gleich stark wie der Absage-Token; eigene Funktion nur der Lesbarkeit wegen. */
export function newConfirmToken(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * Letzte, gesperrte Kontrolle vor dem Speichern: hält der gewählte Platz
 * noch? Sperrt die Zeile dieser Person, damit parallele Anfragen
 * nacheinander prüfen statt gleichzeitig. Gemeinsam für neue Buchungen und
 * das Verschieben — beim Verschieben zählt der Termin selbst nicht mit.
 */
async function clashesInLock(
  tx: Tx,
  input: {
    lessonType: LessonType;
    staffId: string;
    startsAt: Date;
    endsAt: Date;
    /** 2. Kurstag, der ebenso frei sein muss. */
    second?: { startsAt: Date; endsAt: Date } | null;
    excludeBookingId?: string;
  },
): Promise<boolean> {
  await lockStaff(tx, [input.staffId]);

  // Dieselbe Regel wie in findSlots, inklusive Pause: vorher prüfte diese
  // letzte, gesperrte Kontrolle nur die reine Überschneidung. Kamen zwei
  // Anfragen gleichzeitig, konnte ein Termin so direkt an den anderen
  // anschliessen, ohne die Fahrzeit dazwischen. 120 Minuten ist die
  // grösste Pause, die sich im Team-Bereich einstellen lässt.
  const reach = 120 * 60_000;
  // Beide Kurstage des neuen Termins gegen beide Kurstage der bestehenden.
  const windows = [{ startsAt: input.startsAt, endsAt: input.endsAt }];
  if (input.second) windows.push(input.second);
  // Grob vorsortieren: alles im Umkreis beider Kurstage; genau geprüft
  // wird darunter, mit Pause.
  const low = new Date(Math.min(...windows.map((w) => w.startsAt.getTime())) - reach);
  const high = new Date(Math.max(...windows.map((w) => w.endsAt.getTime())) + reach);
  const nearby = await tx
    .select({
      id: bookings.id,
      startsAt: bookings.startsAt,
      endsAt: bookings.endsAt,
      secondStartsAt: bookings.secondStartsAt,
      secondEndsAt: bookings.secondEndsAt,
      lessonTypeId: bookings.lessonTypeId,
      bufferMinutes: lessonTypes.bufferMinutes,
    })
    .from(bookings)
    .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
    .where(
      and(
        eq(bookings.staffId, input.staffId),
        occupiesTime(),
        or(
          and(lt(bookings.startsAt, high), gt(bookings.endsAt, low)),
          and(
            isNotNull(bookings.secondStartsAt),
            lt(bookings.secondStartsAt, high),
            gt(bookings.secondEndsAt, low),
          ),
        ),
        input.excludeBookingId ? ne(bookings.id, input.excludeBookingId) : undefined,
      ),
    );

  const isGroupCourse = input.lessonType.capacity > 1;
  const clash = nearby.filter((row) => {
    // Mitanmeldungen und andere Termine desselben Kurses teilen sich
    // keine Pause, wie in findSlots — nur echte Überschneidung zählt.
    const shared = isGroupCourse && row.lessonTypeId === input.lessonType.id;
    const pause = shared
      ? 0
      : Math.max(input.lessonType.bufferMinutes, row.bufferMinutes ?? 0) * 60_000;
    const parts = [{ startsAt: row.startsAt, endsAt: row.endsAt }];
    if (row.secondStartsAt && row.secondEndsAt) {
      parts.push({ startsAt: row.secondStartsAt, endsAt: row.secondEndsAt });
    }
    // Ein Termin, der genau dann endet, wenn dieser beginnt, ist keine
    // Überschneidung — sonst liessen sich zwei Kurse nicht hintereinander legen.
    return parts.some((part) =>
      windows.some(
        (window) =>
          part.startsAt.getTime() < window.endsAt.getTime() + pause &&
          part.endsAt.getTime() > window.startsAt.getTime() - pause,
      ),
    );
  });

  if (input.lessonType.capacity <= 1) return clash.length > 0;

  // Als Mitanmeldung zählt nur, wer denselben Kurs zur selben Zeit
  // besucht. Ein Termin eines anderen Angebots ist eine Überschneidung,
  // auch wenn er zufällig zur selben Minute beginnt.
  const sameCourse = clash.filter(
    (row) =>
      row.lessonTypeId === input.lessonType.id &&
      row.startsAt.getTime() === input.startsAt.getTime(),
  );
  return clash.length > sameCourse.length || sameCourse.length >= input.lessonType.capacity;
}

/**
 * Gibt es den gewählten Termin noch? Unter der Sperre geprüft: zwischen
 * Auswahl und Speichern kann der Kurs abgesagt oder verschoben, die Zeit
 * gestrichen oder eine Abwesenheit eingetragen worden sein. Ohne diese
 * Kontrolle blieb eine Anmeldung auf einem abgesagten Kurs stehen.
 */
async function stillOffered(
  tx: Tx,
  input: {
    lessonType: LessonType;
    staffId: string;
    startsAt: Date;
    endsAt: Date;
    second: { startsAt: Date; endsAt: Date } | null;
    excludeBookingId?: string;
  },
): Promise<boolean> {
  const slots = await collectSlots({
    lessonType: input.lessonType,
    fromDay: zurichDay(input.startsAt),
    days: 1,
    staffId: input.staffId,
    excludeBookingId: input.excludeBookingId,
    ignoreLeadTime: true,
    onlyAt: input.startsAt,
    executor: tx,
  });
  return slots.some((slot) => sameShape(slot, input));
}

const NOT_FREE = "Dieser Termin ist nicht mehr frei. Bitte wähle einen anderen.";
const JUST_TAKEN = "Dieser Termin wurde eben vergeben. Bitte wähle einen anderen.";

/**
 * Verlegt einen bestehenden Termin — Referenz, Absagelink und Kundendaten
 * bleiben. Prüft unter derselben Sperre wie eine neue Buchung, damit zwei
 * gleichzeitige Wünsche nicht denselben Platz bekommen.
 */
export async function moveBooking(input: {
  bookingId: string;
  lessonType: LessonType;
  staffId: string;
  startsAt: Date;
  /** Kurse: Ende und 2. Kurstag aus dem gewählten Kurstermin (Slot). */
  endsAt?: Date;
  second?: { startsAt: Date; endsAt: Date } | null;
  retentionDays: number;
  /** Verschiebt die Fahrschule, darf die Kundschaft danach kostenlos absagen. */
  movedBy: "kundschaft" | "fahrschule";
  /**
   * Bisheriger Beginn. Hat ihn inzwischen jemand anders verschoben, wird
   * nichts geändert — sonst überschriebe der eine die neue Zeit des anderen.
   */
  expectedStartsAt?: Date;
  /**
   * Muss die neue Zeit angeboten sein (Verfügbarkeit, Kurstermin)? Ohne
   * Angabe nur, wenn die Kundschaft selbst verschiebt; das Team darf einen
   * Termin auch ausserhalb der eingetragenen Zeiten legen.
   */
  mustBeOffered?: boolean;
}): Promise<{ ok: true } | { error: string }> {
  const endsAt =
    input.endsAt ?? new Date(input.startsAt.getTime() + input.lessonType.durationMinutes * 60_000);
  const second = input.second ?? null;
  const lastEnd = second?.endsAt ?? endsAt;
  const purgeAfter = new Date(
    Math.max(lastEnd.getTime(), Date.now()) + input.retentionDays * 24 * 60 * 60 * 1000,
  );

  try {
    return await db.transaction(async (tx) => {
      const target = {
        lessonType: input.lessonType,
        staffId: input.staffId,
        startsAt: input.startsAt,
        endsAt,
        second,
        excludeBookingId: input.bookingId,
      };
      if (await clashesInLock(tx, target)) return { error: JUST_TAKEN };
      if ((input.mustBeOffered ?? input.movedBy === "kundschaft") && !(await stillOffered(tx, target))) {
        return { error: NOT_FREE };
      }
      const moved = await tx
        .update(bookings)
        // Neue Zeit, neue Erinnerung: die alte ging (falls schon verschickt)
        // noch an den früheren Termin.
        .set({
          staffId: input.staffId,
          startsAt: input.startsAt,
          endsAt,
          secondStartsAt: second?.startsAt ?? null,
          secondEndsAt: second?.endsAt ?? null,
          purgeAfter,
          reminderSentAt: null,
          noShowAt: null,
          movedBy: input.movedBy,
          updatedAt: new Date(),
        })
        // Nur ein Termin, der noch steht: wurde er im selben Moment
        // abgesagt, meldete das Verschieben sonst trotzdem Erfolg.
        .where(
          and(
            eq(bookings.id, input.bookingId),
            occupiesTime(),
            input.expectedStartsAt ? eq(bookings.startsAt, input.expectedStartsAt) : undefined,
          ),
        )
        .returning({ id: bookings.id });
      return moved.length > 0
        ? { ok: true as const }
        : { error: "Dieser Termin wurde inzwischen abgesagt oder verschoben. Bitte lade die Seite neu." };
    });
  } catch (error) {
    console.error("Termin konnte nicht verschoben werden:", error);
    return { error: "Der Termin konnte nicht verschoben werden. Bitte versuche es erneut." };
  }
}

/**
 * Legt den Termin an. Die Prüfung auf Doppelbuchung passiert in derselben
 * Transaktion wie das Einfügen — sonst könnten zwei gleichzeitige Anfragen
 * beide den letzten freien Platz bekommen.
 */
export async function createBooking(input: {
  lessonType: LessonType;
  staffId: string;
  startsAt: Date;
  customerName: string;
  /** Leer bedeutet: keine Mailadresse bekannt, etwa bei einer telefonischen Buchung. */
  customerEmail: string;
  customerPhone: string;
  customerNote?: string;
  priceRappen: number;
  promotionLabel?: string | null;
  retentionDays: number;
  /**
   * Online-Buchung: der Termin bleibt "angefragt", bis der Link in der Mail
   * angeklickt ist. Ohne diese Angabe (im Team erfasst) gilt er sofort.
   */
  confirmation?: { token: string; expiresAt: Date };
  /** Häkchen "darf einmal um eine Google-Bewertung bitten". */
  reviewConsent?: boolean;
  /** Kurse: Ende und 2. Kurstag aus dem gewählten Kurstermin (Slot). */
  endsAt?: Date;
  second?: { startsAt: Date; endsAt: Date } | null;
  /**
   * Muss die Zeit angeboten sein (Verfügbarkeit, Kurstermin)? Ohne Angabe
   * nur bei Online-Buchungen; das Team darf auch ausserhalb der
   * eingetragenen Zeiten einen Termin erfassen.
   */
  mustBeOffered?: boolean;
}): Promise<{ reference: string; cancelToken: string } | { error: string }> {
  const endsAt =
    input.endsAt ?? new Date(input.startsAt.getTime() + input.lessonType.durationMinutes * 60_000);
  const second = input.second ?? null;
  const mustBeOffered = input.mustBeOffered ?? input.confirmation !== undefined;
  const cancelToken = newCancelToken();
  // Aufbewahrt wird ab dem letzten Kurstag.
  const lastEnd = second?.endsAt ?? endsAt;
  const purgeAfter = new Date(
    Math.max(lastEnd.getTime(), Date.now()) + input.retentionDays * 24 * 60 * 60 * 1000,
  );

  const save = (reference: string) =>
    db.transaction(async (tx) => {
      const target = {
        lessonType: input.lessonType,
        staffId: input.staffId,
        startsAt: input.startsAt,
        endsAt,
        second,
      };
      if (await clashesInLock(tx, target)) return { error: JUST_TAKEN };
      if (mustBeOffered && !(await stillOffered(tx, target))) return { error: NOT_FREE };

      await tx.insert(bookings).values({
        reference,
        cancelToken,
        staffId: input.staffId,
        lessonTypeId: input.lessonType.id,
        startsAt: input.startsAt,
        endsAt,
        secondStartsAt: second?.startsAt ?? null,
        secondEndsAt: second?.endsAt ?? null,
        status: input.confirmation ? "angefragt" : "bestaetigt",
        confirmToken: input.confirmation?.token ?? null,
        confirmExpiresAt: input.confirmation?.expiresAt ?? null,
        confirmedAt: input.confirmation ? null : new Date(),
        customerName: input.customerName,
        customerEmail: input.customerEmail || null,
        customerPhone: input.customerPhone,
        customerNote: input.customerNote ?? null,
        reviewConsent: input.reviewConsent ?? false,
        priceRappen: input.priceRappen,
        appliedPromotionLabel: input.promotionLabel ?? null,
        purgeAfter,
      });

      return { reference, cancelToken };
    });

  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await save(newReference());
      } catch (error) {
        // Das Kürzel gibt es schon: mit einem neuen noch einmal.
        if (attempt >= 5 || !isReferenceTaken(error)) throw error;
      }
    }
  } catch (error) {
    console.error("Termin konnte nicht gespeichert werden:", error);
    return { error: "Der Termin konnte nicht gespeichert werden. Bitte versuche es erneut." };
  }
}
