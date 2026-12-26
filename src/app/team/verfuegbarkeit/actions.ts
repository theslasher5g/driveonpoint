"use server";

import { and, eq, gte, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { record } from "@/lib/audit";
import { assertPermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { db } from "@/lib/db";
import { availabilityExceptions, availabilityRules, lessonTypes, staffLessonTypes } from "@/lib/db/schema";
import { findSlots } from "@/lib/booking";
import { removeCourseDate } from "@/lib/course-cancel";
import { keepBookedSessions } from "@/lib/course-dates";
import { sessionBlocker } from "@/lib/course-move";
import {
  COURSE_MAX_DAYS,
  courseFormatError,
  furtherDaysOf,
  partsOf,
  seriesOverlap,
  sessionColumns,
  type CourseDay,
} from "@/lib/course-parts";
import { bookingsDuringAbsence, type AbsenceConflict } from "@/lib/absence-conflicts";
import {
  nextOccurrences,
  ruleAppliesOn,
  type RuleFrequency,
} from "@/lib/availability-rules";
import { COURSE_HORIZON_DAYS } from "@/lib/course-horizon";
import { lockStaff } from "@/lib/staff-lock";
import {
  addDays,
  daysBetween,
  formatDayLong,
  isCalendarDay,
  isClockTime,
  minutesSinceMidnight,
  todayInZurich,
  WHOLE_DAY,
  zurichToInstant,
  zurichWeekday,
} from "@/lib/time";

/** Höchstens rund zwei Monate am Stück, damit ein Tippfehler beim Enddatum
 * keine tausend Zeilen erzeugt. */
const MAX_RANGE_DAYS = 62;

function formatDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (rest === 0) return `${hours} Stunde${hours === 1 ? "" : "n"}`;
  if (hours === 0) return `${rest} Minuten`;
  return `${hours} Stunde${hours === 1 ? "" : "n"} ${rest} Minuten`;
}

/**
 * Ein Zeitfenster, das kürzer ist als ein einzelner Termin des Angebots,
 * erzeugt nie einen buchbaren Slot — `findSlots` verwirft es kommentarlos
 * (src/lib/booking.ts). Ohne diese Prüfung trägt man z. B. für den
 * Nothilfekurs (5 Stunden) ein 4-stündiges Fenster ein und wundert sich,
 * warum nichts angezeigt wird.
 */
async function assertWindowFitsOffering(
  lessonTypeId: string,
  von: string,
  bis: string,
): Promise<string | null> {
  const [offering] = await db
    .select({ durationMinutes: lessonTypes.durationMinutes })
    .from(lessonTypes)
    .where(eq(lessonTypes.id, lessonTypeId))
    .limit(1);

  if (!offering) return "Dieses Angebot gibt es nicht mehr.";

  const windowMinutes = minutesSinceMidnight(bis) - minutesSinceMidnight(von);
  if (windowMinutes < offering.durationMinutes) {
    return `Ein Termin dieses Angebots dauert ${formatDuration(offering.durationMinutes)} — das Zeitfenster ist zu kurz, damit einer hineinpasst.`;
  }
  return null;
}

const timeRange = z
  .object({
    von: z.string().refine(isClockTime, "Ungültige Uhrzeit."),
    bis: z.string().refine(isClockTime, "Ungültige Uhrzeit."),
  })
  .refine((value) => minutesSinceMidnight(value.bis) > minutesSinceMidnight(value.von), {
    message: "Das Ende muss nach dem Beginn liegen.",
  });

/** Ein echtes Kalenderdatum: "2026-02-30" passt ins Muster, gibt es aber nicht. */
function calendarDay(message: string) {
  return z.string().refine(isCalendarDay, message);
}

/**
 * Für wen darf die eingeloggte Person eintragen?
 *
 * Ohne diese Prüfung könnte jede angemeldete Person eine fremde
 * Mitarbeiter-Kennung ins Formular schreiben und deren Kalender ändern.
 */
async function resolveTarget(formData: FormData) {
  const user = await assertPermission("verfuegbarkeit.eigene");
  const requested = formData.get("person");

  if (typeof requested === "string" && requested.length > 0 && requested !== user.id) {
    if (!can(user.role, "verfuegbarkeit.alle")) {
      throw new Error("Du darfst nur deine eigene Verfügbarkeit ändern.");
    }
    return { user, staffId: requested };
  }

  return { user, staffId: user.id };
}

/**
 * Prüft, dass die Lektionsart tatsächlich zu den Angeboten dieser Person
 * gehört — sonst liesse sich sonst ein Zeitfenster für ein Angebot
 * eintragen, das die Person gar nicht unterrichtet.
 */
async function assertOffering(staffId: string, lessonTypeId: string): Promise<boolean> {
  const [row] = await db
    .select({ lessonTypeId: staffLessonTypes.lessonTypeId })
    .from(staffLessonTypes)
    .where(
      and(eq(staffLessonTypes.staffId, staffId), eq(staffLessonTypes.lessonTypeId, lessonTypeId)),
    )
    .limit(1);
  return row !== undefined;
}

/** Weitere Kurstage aus dem Formular (verstecktes Feld, als JSON). */
const furtherDaysInput = z
  .array(
    z.object({
      tag: calendarDay("Bitte jeden Kurstag mit Datum angeben."),
      von: z.string().refine(isClockTime, "Bitte jeden Kurstag mit Uhrzeit angeben."),
      bis: z.string().refine(isClockTime, "Bitte jeden Kurstag mit Uhrzeit angeben."),
    }),
  )
  .max(COURSE_MAX_DAYS - 1, `Höchstens ${COURSE_MAX_DAYS} Kurstage.`);

function parseFurtherDays(raw: FormDataEntryValue | null) {
  if (typeof raw !== "string" || raw === "") return furtherDaysInput.safeParse([]);
  let value: unknown = null;
  try {
    value = JSON.parse(raw);
  } catch {
    // Kein JSON: unten als ungültige Angabe gemeldet.
  }
  return furtherDaysInput.safeParse(value);
}

export type AvailabilityState = {
  error?: string;
  ok?: string;
  /** Eingetragen, aber in der Abwesenheit liegen schon gebuchte Termine. */
  conflicts?: AbsenceConflict[];
  /** Seite, auf der sich alle Konflikte auf einmal lösen lassen. */
  resolveHref?: string;
  /** Kurstermin eingetragen, aber (noch) nicht buchbar: was im Weg ist. */
  blocked?: string[];
};

/**
 * Zeit für ein Angebot an einem Datum, auf Wunsch wiederholt: täglich,
 * wöchentlich am selben Wochentag oder monatlich am selben Kalendertag.
 *
 * Wiederkehrend wird es eine Regel, auf Wunsch mit Enddatum — bei Kursen
 * genauso: einzelne Termine einer Serie lassen sich trotzdem absagen oder
 * verschieben (siehe course-dates.ts).
 */
export async function addOfferingDateAction(
  _previous: AvailabilityState,
  formData: FormData,
): Promise<AvailabilityState> {
  const { user, staffId } = await resolveTarget(formData);

  const parsed = z
    .object({
      lessonTypeId: z.string().uuid("Bitte ein Angebot wählen."),
      tag: calendarDay("Bitte ein Datum wählen."),
      wiederholung: z.enum(["einmalig", "taeglich", "woechentlich", "monatlich"]),
      tagBis: calendarDay("Ungültiges Enddatum.").optional(),
      von: z.string(),
      bis: z.string(),
    })
    .safeParse({
      lessonTypeId: formData.get("lessonTypeId"),
      tag: formData.get("tag"),
      wiederholung: formData.get("wiederholung") || "einmalig",
      tagBis: formData.get("tagBis") || undefined,
      von: formData.get("von"),
      bis: formData.get("bis"),
    });

  if (!parsed.success) return { error: parsed.error.issues[0].message };
  const input = parsed.data;

  const range = timeRange.safeParse({ von: input.von, bis: input.bis });
  if (!range.success) return { error: range.error.issues[0].message };

  if (input.tag < todayInZurich()) return { error: "Das Datum liegt in der Vergangenheit." };

  if (!(await assertOffering(staffId, input.lessonTypeId))) {
    return { error: "Dieses Angebot gehört nicht zu dieser Person." };
  }

  const [offering] = await db
    .select()
    .from(lessonTypes)
    .where(eq(lessonTypes.id, input.lessonTypeId))
    .limit(1);
  if (!offering) return { error: "Dieses Angebot gibt es nicht mehr." };
  const isCourse = offering.capacity > 1;

  // Ein Kurs dauert, wie er eingetragen ist (ein ganzer Tag oder zwei
  // halbe); nur Einzellektionen müssen ihre feste Dauer ins Fenster passen.
  if (!isCourse) {
    const fitError = await assertWindowFitsOffering(input.lessonTypeId, input.von, input.bis);
    if (fitError) return { error: fitError };
  }

  // Kurse über mehrere Tage: jeder mit eigenem Datum und eigener Zeit.
  let further: CourseDay[] = [];
  if (isCourse) {
    const days = parseFurtherDays(formData.get("weitereTage"));
    if (!days.success) return { error: days.error.issues[0].message };
    const parts = [
      ...partsOf(input.tag, input.von, input.bis, []),
      ...days.data.flatMap((next) => partsOf(next.tag, next.von, next.bis, [])),
    ];
    const formatError = courseFormatError(offering.slug, parts);
    if (formatError) return { error: formatError };
    further = furtherDaysOf(parts);
    if (input.wiederholung !== "einmalig") {
      const overlap = seriesOverlap(input.wiederholung, input.tag, input.von, input.bis, further);
      if (overlap) return { error: overlap };
    }
  }

  if (input.tagBis && input.tagBis < input.tag) {
    return { error: "Das Enddatum darf nicht vor dem Startdatum liegen." };
  }

  let message: string;
  if (input.wiederholung === "einmalig") {
    await db.transaction(async (tx) => {
      await lockStaff(tx, [staffId]);
      await tx.insert(availabilityExceptions).values({
        staffId,
        lessonTypeId: input.lessonTypeId,
        day: input.tag,
        startTime: input.von,
        endTime: input.bis,
        ...sessionColumns(further),
        available: true,
      });
    });
    message = isCourse ? "Kurstermin eingetragen." : "Datum eingetragen.";
  } else {
    const rule = {
      staffId,
      lessonTypeId: input.lessonTypeId,
      frequency: input.wiederholung,
      weekday: zurichWeekday(input.tag),
      startTime: input.von,
      endTime: input.bis,
      ...sessionColumns(further),
      validFrom: input.tag,
      validUntil: input.tagBis ?? null,
    };
    await db.transaction(async (tx) => {
      await lockStaff(tx, [staffId]);
      await tx.insert(availabilityRules).values(rule);
      if (!isCourse) return;
      // Früher abgesagte Termine zur selben Zeit gehören zu einer alten
      // Serie. Blieben ihre Vermerke stehen, fehlten diese Tage in der neuen.
      const marks = await tx
        .select({ id: availabilityExceptions.id, day: availabilityExceptions.day })
        .from(availabilityExceptions)
        .where(
          and(
            eq(availabilityExceptions.staffId, staffId),
            eq(availabilityExceptions.lessonTypeId, input.lessonTypeId),
            eq(availabilityExceptions.startTime, input.von),
            eq(availabilityExceptions.cancelledSession, true),
            gte(availabilityExceptions.day, input.tag),
          ),
        );
      const outdated = marks.filter((mark) => ruleAppliesOn(rule, mark.day, zurichWeekday(mark.day)));
      if (outdated.length > 0) {
        await tx
          .delete(availabilityExceptions)
          .where(inArray(availabilityExceptions.id, outdated.map((mark) => mark.id)));
      }
    });
    message = isCourse ? "Kursserie eingetragen." : "Wiederkehrende Zeit eingetragen.";
  }

  await record("verfuegbarkeit.datum-erstellt", { id: user.id, label: user.name }, {
    fuer: staffId,
    lektionsart: input.lessonTypeId,
    tag: input.tag,
    wiederholung: input.wiederholung,
    bis: input.tagBis,
  });

  revalidatePath("/team/verfuegbarkeit");
  revalidatePath("/team/kalender");

  const blocked = isCourse
    ? await blockedSessions({
        lessonType: offering,
        staffId,
        frequency: input.wiederholung,
        day: input.tag,
        until: input.tagBis ?? null,
        from: input.von,
        to: input.bis,
        further,
      })
    : [];
  return { ok: message, ...(blocked.length > 0 ? { blocked } : {}) };
}

/** So viele nicht buchbare Termine einer Serie werden einzeln genannt. */
const BLOCKED_SHOWN = 3;

/**
 * Was steht den eben eingetragenen Kursterminen im Weg? Liegt schon eine
 * Fahrstunde oder eine Abwesenheit in der Zeit, erscheint der Kurs nicht in
 * der Buchung — "eingetragen" allein liess glauben, er sei online.
 */
async function blockedSessions(input: {
  lessonType: typeof lessonTypes.$inferSelect;
  staffId: string;
  frequency: "einmalig" | RuleFrequency;
  day: string;
  until: string | null;
  from: string;
  to: string;
  further: CourseDay[];
}): Promise<string[]> {
  const today = todayInZurich();
  const horizonEnd = addDays(today, COURSE_HORIZON_DAYS - 1);
  const days = (
    input.frequency === "einmalig"
      ? [input.day]
      : nextOccurrences(
          {
            frequency: input.frequency,
            weekday: zurichWeekday(input.day),
            validFrom: input.day,
            validUntil: input.until,
          },
          input.day,
          COURSE_HORIZON_DAYS,
        )
  ).filter((day) => day <= horizonEnd && zurichToInstant(day, input.from).getTime() > Date.now());
  if (days.length === 0) return [];

  const slots = await findSlots({
    lessonType: input.lessonType,
    fromDay: days[0],
    days: daysBetween(days[0], days[days.length - 1]) + 1,
    staffId: input.staffId,
    ignoreLeadTime: true,
  });
  const bookable = new Set(slots.filter((slot) => slot.time === input.from).map((slot) => slot.day));

  const reasons: string[] = [];
  let more = 0;
  for (const day of days) {
    if (bookable.has(day)) continue;
    if (reasons.length >= BLOCKED_SHOWN) {
      more += 1;
      continue;
    }
    const parts = partsOf(day, input.from, input.to, input.further);
    // Eine alte Kursform, die ins neue Recht hineinläuft, geht vor: sie
    // bliebe auch ohne Hindernis unbuchbar.
    const formatError = courseFormatError(input.lessonType.slug, parts);
    if (formatError) {
      reasons.push(`${formatDayLong(day)}: ${formatError}`);
      continue;
    }
    const blocker = await sessionBlocker({
      lessonTypeId: input.lessonType.id,
      bufferMinutes: input.lessonType.bufferMinutes,
      staffId: input.staffId,
      parts,
      ownSession: { day, time: input.from },
      ownBookingIds: [],
    });
    if (blocker) reasons.push(`${formatDayLong(day)}: ${blocker}`);
  }
  if (more > 0) reasons.push(`Dazu ${more} weitere ${more === 1 ? "Termin" : "Termine"} der Serie.`);
  return reasons;
}

export async function deleteRuleAction(formData: FormData): Promise<void> {
  const { user, staffId } = await resolveTarget(formData);
  const id = String(formData.get("id") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;

  // Die Kennung der Person steht in der Bedingung: ein fremder Eintrag wird
  // so auch dann nicht gelöscht, wenn jemand die Kennung errät.
  const [rule] = await db
    .select()
    .from(availabilityRules)
    .where(and(eq(availabilityRules.id, id), eq(availabilityRules.staffId, staffId)))
    .limit(1);
  if (!rule) return;

  await db.transaction(async (tx) => {
    // Erst sperren: eine Anmeldung aus demselben Moment zählt so noch mit.
    await lockStaff(tx, [staffId]);
    // Kursserie: Termine mit Anmeldungen bleiben als einzelne Daten stehen.
    await keepBookedSessions(tx, rule);
    await tx.delete(availabilityRules).where(eq(availabilityRules.id, rule.id));
  });

  await record("verfuegbarkeit.regel-geloescht", { id: user.id, label: user.name }, { id });
  revalidatePath("/team/verfuegbarkeit");
  revalidatePath("/team/kalender");
}

export async function addExceptionAction(
  _previous: AvailabilityState,
  formData: FormData,
): Promise<AvailabilityState> {
  const { user, staffId } = await resolveTarget(formData);
  const wholeDay = formData.get("art") === "abwesend" && formData.get("ganztags") === "ja";

  const parsed = z
    .object({
      // Echtes Kalenderdatum: "2026-02-30" passt ins Muster, liess die
      // Datenbank aber mit einem Fehler statt einer Meldung aussteigen.
      tag: calendarDay("Ungültiges Datum."),
      // Für Ferien & Co.: optionales Enddatum, sonst gilt nur `tag` selbst.
      tagBis: calendarDay("Ungültiges Enddatum.").optional(),
      von: z.string(),
      bis: z.string(),
      art: z.enum(["frei", "abwesend"]),
      lessonTypeId: z.string().uuid().optional(),
      notiz: z.string().trim().max(120).optional(),
    })
    .safeParse({
      tag: formData.get("tag"),
      tagBis: formData.get("tagBis") || undefined,
      // "Ganzer Tag" deckt den ganzen Tag ab, egal wie lange die Person an
      // diesem Tag sonst verfügbar ist.
      von: wholeDay ? WHOLE_DAY.from : (formData.get("von") ?? ""),
      bis: wholeDay ? WHOLE_DAY.to : (formData.get("bis") ?? ""),
      art: formData.get("art"),
      lessonTypeId: formData.get("lessonTypeId") || undefined,
      notiz: formData.get("notiz") || undefined,
    });

  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const range = timeRange.safeParse({ von: parsed.data.von, bis: parsed.data.bis });
  if (!range.success) return { error: range.error.issues[0].message };

  // Zusätzliche Zeit gilt immer für ein bestimmtes Angebot: ohne Angebot
  // stünde sie auch jedem Kurs offen und erschiene dort als Kurstermin.
  if (parsed.data.art === "frei" && !parsed.data.lessonTypeId) {
    return { error: "Zusätzliche Zeit bitte beim jeweiligen Angebot eintragen." };
  }

  if (parsed.data.lessonTypeId && !(await assertOffering(staffId, parsed.data.lessonTypeId))) {
    return { error: "Dieses Angebot gehört nicht zu dieser Person." };
  }

  // Nur "zusätzlich frei" für ein bestimmtes Angebot muss ins Zeitfenster
  // dieses Angebots passen. "Abwesend" blockiert einfach eine Zeit, egal
  // wie kurz — und "alle Angebote" hat keine einzelne Dauer zu prüfen.
  if (parsed.data.art === "frei" && parsed.data.lessonTypeId) {
    const fitError = await assertWindowFitsOffering(
      parsed.data.lessonTypeId,
      parsed.data.von,
      parsed.data.bis,
    );
    if (fitError) return { error: fitError };
  }

  const endDay = parsed.data.tagBis ?? parsed.data.tag;
  if (endDay < parsed.data.tag) {
    return { error: "Das Enddatum darf nicht vor dem Startdatum liegen." };
  }

  const days: string[] = [];
  for (let day = parsed.data.tag; day <= endDay; day = addDays(day, 1)) {
    days.push(day);
    if (days.length > MAX_RANGE_DAYS) {
      return { error: `Bitte höchstens ${MAX_RANGE_DAYS} Tage auf einmal eintragen.` };
    }
  }

  // Unter der Sperre: eine Buchung aus demselben Moment sieht die
  // Abwesenheit, oder sie steht danach unten in den Konflikten.
  await db.transaction(async (tx) => {
    await lockStaff(tx, [staffId]);
    await tx.insert(availabilityExceptions).values(
      days.map((day) => ({
        staffId,
        lessonTypeId: parsed.data.lessonTypeId ?? null,
        day,
        startTime: parsed.data.von,
        endTime: parsed.data.bis,
        available: parsed.data.art === "frei",
        note: parsed.data.notiz ?? null,
      })),
    );
  });

  await record("verfuegbarkeit.ausnahme-erstellt", { id: user.id, label: user.name }, {
    fuer: staffId,
    tag: parsed.data.tag,
    bis: endDay !== parsed.data.tag ? endDay : undefined,
    art: parsed.data.art,
    lektionsart: parsed.data.lessonTypeId ?? "alle",
  });

  revalidatePath("/team/verfuegbarkeit");
  revalidatePath("/team/kalender");
  const tage = days.length > 1 ? ` (${days.length} Tage)` : "";

  // Schon gebuchte Termine bleiben trotz Abwesenheit stehen — darauf
  // hinweisen, damit sie abgesagt oder verschoben werden.
  const conflicts =
    parsed.data.art === "abwesend"
      ? await bookingsDuringAbsence({
          staffId,
          days,
          from: parsed.data.von,
          to: parsed.data.bis,
          lessonTypeId: parsed.data.lessonTypeId ?? null,
        })
      : [];

  return {
    ok:
      (parsed.data.art === "frei" ? "Zusätzliche Zeit eingetragen." : "Abwesenheit eingetragen.") +
      tage,
    ...(conflicts.length > 0 ? { conflicts } : {}),
    // Mehrere betroffene Termine: alle auf einer Seite lösen statt einzeln im Kalender.
    ...(conflicts.length > 0 && can(user.role, "kalender.verwalten")
      ? { resolveHref: `/team/kalender/krank?person=${staffId}&von=${parsed.data.tag}&bis=${endDay}` }
      : {}),
  };
}

export async function deleteExceptionAction(formData: FormData): Promise<void> {
  const { user, staffId } = await resolveTarget(formData);
  const id = String(formData.get("id") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;

  const [entry] = await db
    .select({
      day: availabilityExceptions.day,
      startTime: availabilityExceptions.startTime,
      available: availabilityExceptions.available,
      lessonTypeId: availabilityExceptions.lessonTypeId,
      capacity: lessonTypes.capacity,
    })
    .from(availabilityExceptions)
    .leftJoin(lessonTypes, eq(lessonTypes.id, availabilityExceptions.lessonTypeId))
    .where(and(eq(availabilityExceptions.id, id), eq(availabilityExceptions.staffId, staffId)))
    .limit(1);
  if (!entry) return;

  // Ein künftiger Kurstermin mit Anmeldungen lässt sich hier nicht einfach
  // entfernen: die Angemeldeten stünden ohne Kurstermin da und erführen
  // nichts davon. Dafür gibt es "Kurs absagen" im Kalender, mit Mail an alle.
  if (entry.available && entry.lessonTypeId && (entry.capacity ?? 1) > 1) {
    const startsAt = zurichToInstant(entry.day, entry.startTime.slice(0, 5));
    if (startsAt.getTime() > Date.now()) {
      const result = await removeCourseDate({ id, staffId, lessonTypeId: entry.lessonTypeId, startsAt });
      if (!result.removed) {
        redirect(`/team/verfuegbarkeit?person=${staffId}&kursBelegt=${result.participants}&tag=${entry.day}`);
      }
    }
  }

  await db
    .delete(availabilityExceptions)
    .where(and(eq(availabilityExceptions.id, id), eq(availabilityExceptions.staffId, staffId)));

  await record("verfuegbarkeit.ausnahme-geloescht", { id: user.id, label: user.name }, { id });
  revalidatePath("/team/verfuegbarkeit");
  revalidatePath("/team/kalender");
}
