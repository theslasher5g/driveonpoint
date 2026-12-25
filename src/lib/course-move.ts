import "server-only";
import { and, eq, gte, inArray, isNull, lte, notInArray, or } from "drizzle-orm";
import { occupiesTime } from "./booking";
import { sendRescheduleConfirmation, sendWaitlistMoved } from "./booking-mail";
import { courseSession, lockCourseStaff } from "./course-cancel";
import { SECOND_DAY_MAX_OFFSET, secondPartOf, type SecondPart, type SecondPartSource } from "./availability-rules";
import { courseWindows, sessionSources } from "./course-dates";
import { db } from "./db";
import { availabilityExceptions, bookings, lessonTypes, staff, waitlistEntries, type LessonType } from "./db/schema";
import { env } from "./env";
import type { Executor, Tx } from "./staff-lock";
import { addDays, daysBetween, formatDayShort, minutesSinceMidnight, zurichDay, zurichTime, zurichToInstant } from "./time";

/**
 * Einen ganzen Kurstermin auf ein anderes Datum legen — statt abzusagen und
 * alle neu buchen zu lassen. Kurstermin, Anmeldungen und Warteliste ziehen
 * gemeinsam um; wer fest angemeldet ist oder wartet, bekommt eine Mail mit
 * der neuen Zeit.
 */

function toTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

type Sources = Awaited<ReturnType<typeof sessionSources>>;
type Source = Sources["dates"][number] | Sources["rules"][number];
type Participant = Awaited<ReturnType<typeof courseSession>>["participants"][number];
/** Länge des (1.) Kurstags und der 2. Kurstag als Abstand mit Zeiten. */
type Shape = { windowMinutes: number; second: SecondPartSource | null };

function shapeOfSource(source: Source): Shape {
  return {
    windowMinutes:
      minutesSinceMidnight(source.endTime.slice(0, 5)) - minutesSinceMidnight(source.startTime.slice(0, 5)),
    second: source.secondDayOffset ? source : null,
  };
}

function shapeOfBooking(booked: Participant, startsAt: Date): Shape {
  return {
    windowMinutes: Math.round((booked.endsAt.getTime() - startsAt.getTime()) / 60_000),
    second:
      booked.secondStartsAt && booked.secondEndsAt
        ? {
            secondDayOffset: daysBetween(zurichDay(startsAt), zurichDay(booked.secondStartsAt)),
            secondStartTime: zurichTime(booked.secondStartsAt),
            secondEndTime: zurichTime(booked.secondEndsAt),
          }
        : null,
  };
}

/**
 * Wie ein Kurstermin aussieht. Aus dem Eintrag unter Verfügbarkeit; fehlt der
 * (etwa weil die Serie inzwischen gelöscht ist), aus den Anmeldungen — so
 * verlieren die Angemeldeten ihren 2. Kurstag nicht. Die Seite zum
 * Verschieben zeigt damit genau das an, was beim Verschieben passiert.
 */
export async function courseShape(
  lessonTypeId: string,
  startsAt: Date,
  fallbackMinutes: number,
): Promise<{ sources: Sources } & Shape> {
  const sources = await sessionSources(lessonTypeId, zurichDay(startsAt), zurichTime(startsAt));
  const source = sources.dates[0] ?? sources.rules[0];
  if (source) return { sources, ...shapeOfSource(source) };
  const [booked] = (await courseSession(lessonTypeId, startsAt)).participants;
  return {
    sources,
    ...(booked ? shapeOfBooking(booked, startsAt) : { windowMinutes: fallbackMinutes, second: null }),
  };
}

/** Eine Kursleitung (oder die Anmeldungen ohne) mit ihrer neuen Zeit. */
type Group = {
  staffId: string | null;
  endTime: string;
  endMinutes: number;
  secondPart: SecondPart | null;
  endsAt: Date;
  second: { startsAt: Date; endsAt: Date } | null;
};

type MoveInput = {
  lessonTypeId: string;
  startsAt: Date;
  newDay: string;
  newTime: string;
};

type Moved = {
  lessonType: LessonType;
  participants: (Pick<Participant, "reference" | "status" | "customerName" | "customerEmail" | "cancelToken"> & {
    group: Group;
  })[];
  waiting: { email: string; name: string; token: string }[];
};

export async function moveCourseSession({
  message,
  ...input
}: MoveInput & { message: string | null }): Promise<
  { ok: true; moved: string[]; waitlist: number; mailsFailed: number } | { error: string }
> {
  const { startsAt, newDay, newTime } = input;
  // Lesen, prüfen und umziehen unter derselben Sperre wie eine Buchung:
  // vorher blieb eine Anmeldung aus demselben Moment am alten Datum zurück,
  // und eine Fahrstunde konnte noch auf die neue Zeit fallen.
  const result = await db.transaction((tx) => moveInLock(tx, input));
  if ("error" in result) return result;
  const { lessonType, participants, waiting } = result;

  // Mails erst nach dem Umzug: ein Mailproblem soll ihn nicht aufhalten.
  let mailsFailed = 0;
  for (const entry of participants) {
    // Wer die Buchung noch nicht bestätigt hat, bekommt keine Mail zu einem
    // Termin, den es für die Person noch gar nicht fest gibt. Die neue Zeit
    // steht auf der Seite hinter dem Bestätigungslink.
    if (!entry.customerEmail || entry.status === "angefragt") continue;
    try {
      await sendRescheduleConfirmation({
        to: entry.customerEmail,
        name: entry.customerName ?? "",
        reference: entry.reference,
        cancelToken: entry.cancelToken,
        lessonName: lessonType.name,
        day: newDay,
        time: newTime,
        previousStartsAt: startsAt,
        durationMinutes: lessonType.durationMinutes,
        capacity: lessonType.capacity,
        byCustomer: false,
        message,
        endsAt: entry.group.endsAt,
        second: entry.group.second,
      });
    } catch (error) {
      mailsFailed += 1;
      console.error("Mail zum verschobenen Kurs konnte nicht versendet werden:", error);
    }
  }
  for (const entry of waiting) {
    try {
      await sendWaitlistMoved({
        to: entry.email,
        name: entry.name,
        lessonName: lessonType.name,
        day: newDay,
        time: newTime,
        previousStartsAt: startsAt,
        message,
        removeToken: entry.token,
      });
    } catch (error) {
      mailsFailed += 1;
      console.error("Wartelisten-Mail zum verschobenen Kurs konnte nicht versendet werden:", error);
    }
  }

  return {
    ok: true,
    moved: participants.map((entry) => entry.reference),
    waitlist: waiting.length,
    mailsFailed,
  };
}

async function moveInLock(
  tx: Tx,
  { lessonTypeId, startsAt, newDay, newTime }: MoveInput,
): Promise<Moved | { error: string }> {
  await lockCourseStaff(tx, lessonTypeId, startsAt);
  const { lessonType, participants, waiting } = await courseSession(lessonTypeId, startsAt, tx);
  if (!lessonType || lessonType.capacity <= 1) return { error: "Das ist kein Kurstermin." };

  const newStartsAt = zurichToInstant(newDay, newTime);
  if (newStartsAt.getTime() <= Date.now()) return { error: "Die neue Zeit liegt in der Vergangenheit." };
  if (newStartsAt.getTime() === startsAt.getTime()) return { error: "Das ist dieselbe Zeit wie bisher." };

  const oldDay = zurichDay(startsAt);
  const oldTime = zurichTime(startsAt);
  const { dates, rules } = await sessionSources(lessonTypeId, oldDay, oldTime, tx);
  // Zwischen Öffnen der Seite und Absenden abgesagt oder schon verschoben.
  if (dates.length + rules.length + participants.length === 0) {
    return { error: "Diesen Kurstermin gibt es nicht mehr. Bitte lade den Kalender neu." };
  }

  // Der Kurstermin unter Verfügbarkeit gibt das Zeitfenster vor (etwa
  // 18–21 Uhr); verschoben wird es als Ganzes. Er ist ein einzelnes Datum
  // oder ein Termin einer Serie. Geben ihn zwei Personen, behält jede ihre
  // Kursdauer und ihren 2. Kurstag.
  const groups: Group[] = [];
  for (const staffId of new Set([...dates, ...rules, ...participants].map((row) => row.staffId))) {
    const source =
      dates.find((date) => date.staffId === staffId) ?? rules.find((rule) => rule.staffId === staffId);
    const booked = participants.find((entry) => entry.staffId === staffId);
    const shape = source
      ? shapeOfSource(source)
      : booked
        ? shapeOfBooking(booked, startsAt)
        : { windowMinutes: lessonType.durationMinutes, second: null };
    const endMinutes = minutesSinceMidnight(newTime) + shape.windowMinutes;
    if (endMinutes >= 24 * 60) return { error: "Der Kurs würde über Mitternacht dauern." };
    // Ein 2. Kurstag wandert im selben Abstand mit (VKU Montag und Mittwoch
    // bleibt Montag und Mittwoch).
    const secondPart = shape.second ? secondPartOf(shape.second, newDay) : null;
    groups.push({
      staffId,
      endTime: toTime(endMinutes),
      endMinutes,
      secondPart,
      endsAt: zurichToInstant(newDay, toTime(endMinutes)),
      second: secondPart && {
        startsAt: zurichToInstant(secondPart.day, secondPart.startTime),
        endsAt: zurichToInstant(secondPart.day, secondPart.endTime),
      },
    });
  }

  // Gibt es zur neuen Zeit schon einen Kurstermin dieses Angebots?
  const atNewTime = await sessionSources(lessonTypeId, newDay, newTime, tx);
  if (atNewTime.dates.length > 0 || atNewTime.rules.length > 0) {
    return { error: "Zu dieser Zeit gibt es schon einen Kurstermin. Wähle eine andere Zeit." };
  }

  for (const group of groups) {
    if (!group.staffId) continue;
    const blocker = await sessionBlocker(
      {
        lessonTypeId,
        bufferMinutes: lessonType.bufferMinutes,
        staffId: group.staffId,
        parts: sessionParts(newDay, newTime, group.endTime, group.secondPart),
        ownSession: { day: oldDay, time: oldTime },
        ownBookingIds: participants.map((entry) => entry.id),
      },
      tx,
    );
    if (blocker) return { error: blocker };
  }

  const groupOf = (staffId: string | null) => groups.find((group) => group.staffId === staffId)!;
  for (const date of dates) {
    await tx
      .update(availabilityExceptions)
      .set({ day: newDay, startTime: newTime, endTime: groupOf(date.staffId).endTime })
      .where(eq(availabilityExceptions.id, date.id));
  }
  // Termin einer Serie: am alten Tag fällt er aus, am neuen steht er als
  // einzelnes Datum. Die Serie selbst bleibt, wie sie ist.
  if (rules.length > 0) {
    await tx.insert(availabilityExceptions).values(
      rules.map((rule) => ({
        staffId: rule.staffId,
        lessonTypeId,
        day: oldDay,
        startTime: oldTime,
        endTime: rule.endTime,
        available: false,
        cancelledSession: true,
        note: "Kurstermin verschoben",
      })),
    );
    // Stand am alten Tag zusätzlich ein einzelnes Datum, ist das schon umgezogen.
    const alone = rules.filter((rule) => !dates.some((date) => date.staffId === rule.staffId));
    if (alone.length > 0) {
      await tx.insert(availabilityExceptions).values(
        alone.map((rule) => ({
          staffId: rule.staffId,
          lessonTypeId,
          day: newDay,
          startTime: newTime,
          endTime: groupOf(rule.staffId).endTime,
          secondDayOffset: rule.secondDayOffset,
          secondStartTime: rule.secondStartTime,
          secondEndTime: rule.secondEndTime,
          available: true,
        })),
      );
    }
  }

  const moved: Moved["participants"] = [];
  for (const group of groups) {
    const rows = await tx
      .update(bookings)
      .set({
        startsAt: newStartsAt,
        endsAt: group.endsAt,
        secondStartsAt: group.second?.startsAt ?? null,
        secondEndsAt: group.second?.endsAt ?? null,
        purgeAfter: new Date(
          Math.max((group.second?.endsAt ?? group.endsAt).getTime(), Date.now()) +
            env.retentionDays * 24 * 60 * 60 * 1000,
        ),
        reminderSentAt: null,
        movedBy: "fahrschule",
        updatedAt: new Date(),
      })
      // Nur wer noch hier angemeldet ist: eine Absage aus demselben Moment
      // bleibt eine Absage am alten Datum, und es geht keine Mail raus.
      .where(
        and(
          eq(bookings.lessonTypeId, lessonTypeId),
          eq(bookings.startsAt, startsAt),
          group.staffId ? eq(bookings.staffId, group.staffId) : isNull(bookings.staffId),
          occupiesTime(),
        ),
      )
      .returning({
        reference: bookings.reference,
        status: bookings.status,
        customerName: bookings.customerName,
        customerEmail: bookings.customerEmail,
        cancelToken: bookings.cancelToken,
      });
    moved.push(...rows.map((row) => ({ ...row, group })));
  }
  if (waiting.length > 0) {
    await tx
      .update(waitlistEntries)
      .set({ startsAt: newStartsAt })
      .where(inArray(waitlistEntries.id, waiting.map((entry) => entry.id)));
  }
  return { lessonType, participants: moved, waiting };
}

type Part = { day: string; start: number; end: number };

/** Kurstage als Minuten im jeweiligen Tag, für sessionBlocker. */
export function sessionParts(day: string, from: string, to: string, second: SecondPart | null): Part[] {
  return [
    { day, start: minutesSinceMidnight(from), end: minutesSinceMidnight(to) },
    ...(second
      ? [{ day: second.day, start: minutesSinceMidnight(second.startTime), end: minutesSinceMidnight(second.endTime) }]
      : []),
  ];
}

/**
 * Steht der Kursleitung zur neuen Zeit etwas im Weg? Dieselben Hürden wie
 * beim Buchen (findSlots): eigene Termine samt Pause und 2. Kurstag,
 * Abwesenheiten, geplante Termine anderer Kurse und andere Termine
 * desselben Kurses, die sich halb überschneiden. Vorher prüfte der Umzug
 * nur die reine Überschneidung mit Buchungen am 1. Tag — ein Kurs liess
 * sich so in einen leeren Nothilfekurs, über einen anderen VKU-Abend oder
 * mit dem 2. Kurstag in die Ferien legen. Beim Eintragen eines neuen
 * Kurstermins sagt dieselbe Prüfung, warum er sich nicht buchen lässt.
 */
export async function sessionBlocker(
  input: {
    lessonTypeId: string;
    bufferMinutes: number;
    staffId: string;
    /** Neue Kurstage als Minuten im jeweiligen Tag. */
    parts: Part[];
    /** Der Kurstermin selbst (beim Umzug der bisherige) ist kein Hindernis. */
    ownSession: { day: string; time: string };
    ownBookingIds: string[];
  },
  executor: Executor = db,
): Promise<string | null> {
  const days = input.parts.map((part) => part.day).sort();
  const [person] = await executor
    .select({ name: staff.name })
    .from(staff)
    .where(eq(staff.id, input.staffId))
    .limit(1);
  const who = person?.name ?? "Die Kursleitung";
  const overlaps = (day: string, start: number, end: number, pause: number) =>
    input.parts.some((part) => part.day === day && start - pause < part.end && end + pause > part.start);

  // Buchungen, auch mit 2. Kurstag an einem der neuen Tage.
  const reachFrom = zurichToInstant(addDays(days[0], -SECOND_DAY_MAX_OFFSET), "00:00");
  const reachTo = zurichToInstant(days[days.length - 1], "23:59");
  const taken = await executor
    .select({
      lessonTypeId: bookings.lessonTypeId,
      startsAt: bookings.startsAt,
      endsAt: bookings.endsAt,
      secondStartsAt: bookings.secondStartsAt,
      secondEndsAt: bookings.secondEndsAt,
      bufferMinutes: lessonTypes.bufferMinutes,
      lessonName: lessonTypes.name,
    })
    .from(bookings)
    .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
    .where(
      and(
        eq(bookings.staffId, input.staffId),
        occupiesTime(),
        gte(bookings.startsAt, reachFrom),
        lte(bookings.startsAt, reachTo),
        input.ownBookingIds.length > 0 ? notInArray(bookings.id, input.ownBookingIds) : undefined,
      ),
    );
  for (const row of taken) {
    // Anmeldungen zu einem anderen Termin desselben Kurses teilen sich keine
    // Pause (wie in findSlots); alles andere braucht die grössere der beiden.
    const pause =
      row.lessonTypeId === input.lessonTypeId ? 0 : Math.max(input.bufferMinutes, row.bufferMinutes ?? 0);
    const rowParts: [Date, Date][] = [[row.startsAt, row.endsAt]];
    if (row.secondStartsAt && row.secondEndsAt) rowParts.push([row.secondStartsAt, row.secondEndsAt]);
    for (const [from, to] of rowParts) {
      if (overlaps(zurichDay(from), minutesSinceMidnight(zurichTime(from)), minutesSinceMidnight(zurichTime(to)), pause)) {
        return `${who} hat zu dieser Zeit schon einen Termin (${row.lessonName ?? "Termin"}, ${zurichDay(from) === input.parts[0].day ? "" : `${formatDayShort(zurichDay(from))}, `}${zurichTime(from)} Uhr).`;
      }
    }
  }

  // Abwesenheiten an einem der neuen Tage (ausgefallene Kurstermine zählen nicht).
  const absences = await executor
    .select({
      day: availabilityExceptions.day,
      startTime: availabilityExceptions.startTime,
      endTime: availabilityExceptions.endTime,
    })
    .from(availabilityExceptions)
    .where(
      and(
        eq(availabilityExceptions.staffId, input.staffId),
        inArray(availabilityExceptions.day, days),
        eq(availabilityExceptions.available, false),
        eq(availabilityExceptions.cancelledSession, false),
        or(isNull(availabilityExceptions.lessonTypeId), eq(availabilityExceptions.lessonTypeId, input.lessonTypeId)),
      ),
    );
  const absent = absences.find((row) =>
    overlaps(row.day, minutesSinceMidnight(row.startTime.slice(0, 5)), minutesSinceMidnight(row.endTime.slice(0, 5)), 0),
  );
  if (absent) {
    return `${who} ist ${absent.day === input.parts[0].day ? "zu dieser Zeit" : `am ${formatDayShort(absent.day)}`} als abwesend eingetragen.`;
  }

  // Geplante Kurstermine — andere Kurse samt Pause, derselbe Kurs ohne.
  const windows = await courseWindows(
    {
      fromDay: addDays(days[0], -SECOND_DAY_MAX_OFFSET),
      untilDay: days[days.length - 1],
      staffIds: [input.staffId],
    },
    executor,
  );
  for (const window of windows) {
    const same = window.lessonTypeId === input.lessonTypeId;
    if (same && window.day === input.ownSession.day && window.startTime === input.ownSession.time) continue;
    const pause = same ? 0 : Math.max(input.bufferMinutes, window.bufferMinutes);
    for (const part of [{ day: window.day, startTime: window.startTime, endTime: window.endTime }, window.second]) {
      if (part && overlaps(part.day, minutesSinceMidnight(part.startTime), minutesSinceMidnight(part.endTime), pause)) {
        return `${who} hat zu dieser Zeit schon einen ${same ? "anderen Termin dieses Kurses" : "Kurstermin"} (${formatDayShort(part.day)}, ${part.startTime} Uhr).`;
      }
    }
  }
  return null;
}
