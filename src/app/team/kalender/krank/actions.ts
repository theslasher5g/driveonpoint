"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { record } from "@/lib/audit";
import { assertPermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import type { SessionUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { availabilityExceptions, staff } from "@/lib/db/schema";
import { cancelBookingByStaff } from "@/lib/staff-cancel";
import { lockStaff } from "@/lib/staff-lock";
import { notifyStaff } from "@/lib/staff-notify";
import { affectedTerms, handOverTerm } from "@/lib/substitute";
import { daysBetween, formatDayShort, isCalendarDay, todayInZurich, WHOLE_DAY, zurichDay, zurichTime } from "@/lib/time";
import { MAX_DAYS } from "./limits";

export type SickState = {
  error?: string;
  handedOver?: number;
  cancelled?: number;
  /** Was nicht ging, mit Grund. */
  failed?: string[];
  /** Ohne Mail abgesagt: diese Leute wissen noch nichts. */
  calls?: { name: string; phone: string | null; when: string }[];
};

function readTarget(user: SessionUser, formData: FormData) {
  const staffId = String(formData.get("person") ?? "");
  const from = String(formData.get("von") ?? "");
  const to = String(formData.get("bis") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(staffId) || !isCalendarDay(from) || !isCalendarDay(to)) return null;
  if (from > to || daysBetween(from, to) >= MAX_DAYS) return null;
  if (staffId !== user.id && !can(user.role, "verfuegbarkeit.alle")) return null;
  return { staffId, from: from < todayInZurich() ? todayInZurich() : from, to };
}

function refresh() {
  revalidatePath("/team");
  revalidatePath("/team/kalender");
  revalidatePath("/team/kalender/krank");
  revalidatePath("/team/verfuegbarkeit");
}

/** Führt für jeden betroffenen Termin aus, was auf der Seite gewählt ist. */
export async function resolveAbsenceAction(_previous: SickState, formData: FormData): Promise<SickState> {
  const user = await assertPermission("kalender.verwalten");
  const target = readTarget(user, formData);
  if (!target) return { error: "Bitte wähle Person und Datum nochmals." };

  const state = { handedOver: 0, cancelled: 0, failed: [] as string[], calls: [] as NonNullable<SickState["calls"]> };
  // Frisch gelesen, nicht aus dem Formular: gewählt werden kann nur, was
  // diese Person an diesen Tagen wirklich noch hat.
  const { terms } = await affectedTerms(target);
  for (const term of terms) {
    const choice = String(formData.get(`wahl-${term.id}`) ?? "");
    const isCourse = term.lessonType.capacity > 1;
    const when = `${formatDayShort(zurichDay(term.startsAt))}, ${zurichTime(term.startsAt)} Uhr`;
    const [first] = term.participants;
    const label = `${when}, ${isCourse ? term.lessonType.name : (first.name ?? term.lessonType.name)}`;

    try {
      if (choice === "absagen" && !isCourse) {
        const result = await cancelBookingByStaff(term.id, user);
        if (result?.outcome !== "abgesagt") continue;
        state.cancelled += 1;
        if (result.mail !== "ja") {
          state.calls.push({ name: result.customerName ?? "Unbekannt", phone: result.customerPhone, when });
        }
      } else if (/^[0-9a-f-]{36}$/i.test(choice)) {
        const result = await handOverTerm(term, target.staffId, choice);
        if ("error" in result) {
          state.failed.push(`${label}: ${result.error}`);
          continue;
        }
        state.handedOver += 1;
        const [substitute] = await db.select({ name: staff.name }).from(staff).where(eq(staff.id, choice)).limit(1);
        await record("buchung.uebergeben", { id: user.id, label: user.name }, {
          referenzen: result.references,
          von: target.staffId,
          auf: substitute?.name,
        });
        const notice = {
          lessonName: term.lessonType.name,
          customerName: isCourse ? null : first.name,
          ...(isCourse ? { participants: term.participants.length, parts: term.parts } : {}),
          startsAt: [term.startsAt],
        };
        await notifyStaff(choice, { kind: "uebernommen", ...notice }, user.id);
        await notifyStaff(target.staffId, { kind: "abgegeben", ...notice }, user.id);
      }
    } catch (error) {
      // Ein Termin, der klemmt, soll die übrigen nicht aufhalten.
      console.error("Termin bei Abwesenheit konnte nicht erledigt werden:", error);
      state.failed.push(`${label}: Das hat nicht geklappt. Bitte versuche es nochmals.`);
    }
  }

  refresh();
  if (state.handedOver + state.cancelled + state.failed.length === 0) {
    return { error: "Es ist noch nichts gewählt." };
  }
  return state;
}

/** Trägt die fehlenden Tage als ganztägig abwesend ein. */
export async function markAbsentAction(formData: FormData): Promise<void> {
  const user = await assertPermission("kalender.verwalten");
  const target = readTarget(user, formData);
  if (!target) return;

  const days = await db.transaction(async (tx) => {
    await lockStaff(tx, [target.staffId]);
    const [person] = await tx
      .select({ id: staff.id })
      .from(staff)
      .where(and(eq(staff.id, target.staffId), eq(staff.active, true)))
      .limit(1);
    if (!person) return [];
    // Unter der Sperre: ein doppelter Klick trägt den Tag nicht zweimal ein.
    const { daysWithoutAbsence } = await affectedTerms({ ...target, executor: tx });
    if (daysWithoutAbsence.length === 0) return [];
    await tx.insert(availabilityExceptions).values(
      daysWithoutAbsence.map((day) => ({
        staffId: target.staffId,
        lessonTypeId: null,
        day,
        startTime: WHOLE_DAY.from,
        endTime: WHOLE_DAY.to,
        available: false,
      })),
    );
    return daysWithoutAbsence;
  });

  if (days.length > 0) {
    await record("verfuegbarkeit.ausnahme-erstellt", { id: user.id, label: user.name }, {
      fuer: target.staffId,
      tag: days[0],
      bis: days.length > 1 ? days[days.length - 1] : undefined,
      art: "abwesend",
      lektionsart: "alle",
    });
  }
  refresh();
}
