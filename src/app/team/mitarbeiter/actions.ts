"use server";

import { bookingParts, lastEnd, sameParts, type SlotPart } from "@/lib/course-parts";
import { randomBytes } from "node:crypto";
import { and, count, eq, gt, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { record } from "@/lib/audit";
import { notifyAccountChange } from "@/lib/auth/account-mail";
import { assertPermission } from "@/lib/auth/guard";
import { clearSecondFactorLimits } from "@/lib/auth/second-factor";
import { destroyAllSessions, hashPassword, newCalendarToken } from "@/lib/auth/session";
import { bookingTimes, findSlots, occupiesTime } from "@/lib/booking";
import { sendRebookRequest } from "@/lib/booking-mail";
import { keepBookedSessions } from "@/lib/course-dates";
import { db } from "@/lib/db";
import {
  availabilityExceptions,
  availabilityRules,
  bookings,
  lessonTypes,
  staff,
  staffLessonTypes,
  staffRole,
} from "@/lib/db/schema";
import { clearBucket } from "@/lib/rate-limit";
import { notifyStaff } from "@/lib/staff-notify";
import { lockStaff, type Executor, type Tx } from "@/lib/staff-lock";
import { zurichDay, zurichTime, zurichToInstant } from "@/lib/time";

export type StaffState = {
  error?: string;
  ok?: string;
  password?: string;
  /** Eingaben nach einem Fehler, damit das Formular nicht leer dasteht. */
  values?: { name: string; email: string; telefon: string; rolle: string };
};

/**
 * Führt eine Änderung aus, die jemandem die Administration nimmt, und macht
 * sie rückgängig, falls danach kein aktives Administrationskonto mehr da
 * wäre — sonst käme niemand mehr an die Mitarbeiterverwaltung.
 *
 * Die Sperre reiht solche Änderungen hintereinander: zwei Personen, die sich
 * im selben Moment gegenseitig herabstufen, sähen sonst beide noch die andere.
 */
async function keepingOneAdmin(change: (tx: Tx) => Promise<unknown>): Promise<boolean> {
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('letzte-administration'))`);
      await change(tx);
      const [remaining] = await tx
        .select({ anzahl: count() })
        .from(staff)
        .where(and(eq(staff.role, "admin"), eq(staff.active, true)));
      if ((remaining?.anzahl ?? 0) === 0) throw new NoAdminLeft();
    });
    return true;
  } catch (error) {
    if (error instanceof NoAdminLeft) return false;
    throw error;
  }
}

class NoAdminLeft extends Error {}

/**
 * Erzeugt ein Startpasswort, das man am Telefon durchgeben kann.
 * Ohne I, l, O und 0 — die werden beim Vorlesen zuverlässig verwechselt.
 */
function temporaryPassword(): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyzACDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(14);
  let out = "";
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return `${out.slice(0, 5)}-${out.slice(5, 10)}-${out.slice(10)}`;
}

const createSchema = z.object({
  name: z.string().trim().min(2, "Der Name fehlt.").max(120, "Der Name ist zu lang."),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Diese Mailadresse stimmt nicht.")
    .max(180, "Die Adresse ist zu lang."),
  telefon: z.string().trim().max(30).optional(),
  rolle: z.enum(staffRole.enumValues),
});

export async function createStaffAction(
  _previous: StaffState,
  formData: FormData,
): Promise<StaffState> {
  const admin = await assertPermission("mitarbeiter.verwalten");

  const text = (field: string) => String(formData.get(field) ?? "").slice(0, 200);
  const values = {
    name: text("name"),
    email: text("email"),
    telefon: text("telefon"),
    rolle: text("rolle"),
  };

  const parsed = createSchema.safeParse({
    name: formData.get("name"),
    email: formData.get("email"),
    telefon: formData.get("telefon") || undefined,
    rolle: formData.get("rolle"),
  });

  if (!parsed.success) return { error: parsed.error.issues[0].message, values };
  const input = parsed.data;

  const [existing] = await db
    .select({ id: staff.id })
    .from(staff)
    .where(eq(staff.email, input.email))
    .limit(1);

  if (existing) return { error: "Für diese Mailadresse gibt es bereits ein Konto.", values };

  const password = temporaryPassword();

  const [created] = await db
    .insert(staff)
    .values({
      name: input.name,
      email: input.email,
      phone: input.telefon ?? null,
      role: input.rolle,
      passwordHash: await hashPassword(password),
      mustChangePassword: true,
      calendarToken: newCalendarToken(),
    })
    .returning({ id: staff.id });

  await record("mitarbeiter.angelegt", { id: admin.id, label: admin.name }, {
    neu: created.id,
    rolle: input.rolle,
  });

  revalidatePath("/team/mitarbeiter");

  // Das Passwort wird nur hier einmal zurückgegeben. Gespeichert ist nur der
  // Hash — auch die Administration kann es später nicht mehr nachschlagen.
  return {
    ok: `Konto für ${input.name} angelegt.`,
    password,
  };
}

export async function updateRoleAction(formData: FormData): Promise<void> {
  const admin = await assertPermission("mitarbeiter.verwalten");

  const id = String(formData.get("id") ?? "");
  const role = String(formData.get("rolle") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  if (!staffRole.enumValues.includes(role as never)) return;

  // Die eigene Rolle bleibt tabu: sonst nimmt sich jemand versehentlich
  // selbst die Rechte und niemand kann sie zurückgeben.
  if (id === admin.id) return;

  const done = await keepingOneAdmin((tx) =>
    tx
      .update(staff)
      .set({ role: role as (typeof staffRole.enumValues)[number], updatedAt: new Date() })
      .where(eq(staff.id, id)),
  );
  if (!done) redirect("/team/mitarbeiter?fehler=administration-noetig");

  await record("mitarbeiter.rolle-geaendert", { id: admin.id, label: admin.name }, { id, rolle: role });
  revalidatePath("/team/mitarbeiter");
}

export async function toggleActiveAction(formData: FormData): Promise<void> {
  const admin = await assertPermission("mitarbeiter.verwalten");

  const id = String(formData.get("id") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  if (id === admin.id) return;

  const activate = formData.get("aktiv") === "ja";

  const done = await keepingOneAdmin((tx) =>
    tx
      .update(staff)
      .set({
        active: activate,
        // Der Kalender-Link funktioniert ohne Anmeldung und lebte nach einer
        // Wiederfreigabe sonst einfach weiter.
        ...(activate ? {} : { calendarToken: newCalendarToken() }),
        updatedAt: new Date(),
      })
      .where(eq(staff.id, id)),
  );
  if (!done) redirect("/team/mitarbeiter?fehler=administration-noetig");

  // Ein deaktiviertes Konto muss sofort draussen sein, nicht erst, wenn
  // die Sitzung von selbst abläuft.
  if (!activate) await destroyAllSessions(id);

  await record("mitarbeiter.umgeschaltet", { id: admin.id, label: admin.name }, { id, aktiv: activate });
  revalidatePath("/team/mitarbeiter");
}

export async function resetPasswordAction(
  _previous: StaffState,
  formData: FormData,
): Promise<StaffState> {
  const admin = await assertPermission("mitarbeiter.verwalten");

  const id = String(formData.get("id") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { error: "Unbekanntes Konto." };
  // Das eigene Passwort nur mit dem bisherigen: sonst machte sich jemand mit
  // einer offenen Administrationssitzung das Konto dauerhaft zu eigen.
  if (id === admin.id) {
    return { error: "Das eigene Passwort änderst du unter „Mein Konto“." };
  }

  const [person] = await db
    .select({ name: staff.name, email: staff.email })
    .from(staff)
    .where(eq(staff.id, id))
    .limit(1);

  if (!person) return { error: "Unbekanntes Konto." };

  const password = temporaryPassword();
  await db
    .update(staff)
    .set({
      passwordHash: await hashPassword(password),
      mustChangePassword: true,
      calendarToken: newCalendarToken(),
      updatedAt: new Date(),
    })
    .where(eq(staff.id, id));

  await destroyAllSessions(id);
  // Fehlversuche mit dem alten Passwort sollen die Person nicht aufhalten.
  await clearBucket(`login-konto:${person.email}`);
  await record("mitarbeiter.passwort-zurueckgesetzt", { id: admin.id, label: admin.name }, { id });
  notifyAccountChange(person, "passwort-durch-administration");
  revalidatePath("/team/mitarbeiter");

  return { ok: `Neues Startpasswort für ${person.name}:`, password };
}

export async function setLessonTypesAction(formData: FormData): Promise<void> {
  const admin = await assertPermission("mitarbeiter.verwalten");

  const id = String(formData.get("id") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;

  const ids = (field: string) =>
    formData
      .getAll(field)
      .map(String)
      .filter((value) => /^[0-9a-f-]{36}$/i.test(value));
  const chosen = ids("angebot");
  // Entzogen wird nur, was im Formular stand und abgewählt wurde. „Nicht
  // angekreuzt“ allein genügt nicht: ein Angebot, das inzwischen dazukam oder
  // gar nicht angezeigt wurde, verlöre sonst Zuteilung und Verfügbarkeit.
  const removed = ids("gezeigt").filter((value) => !chosen.includes(value));

  await db.transaction(async (tx) => {
    // Keine Buchung soll zwischen Prüfung und Aufräumen dazukommen.
    await lockStaff(tx, [id]);
    if (chosen.length > 0) {
      await tx
        .insert(staffLessonTypes)
        .values(chosen.map((lessonTypeId) => ({ staffId: id, lessonTypeId })))
        .onConflictDoNothing();
    }
    if (removed.length === 0) return;
    await tx
      .delete(staffLessonTypes)
      .where(and(eq(staffLessonTypes.staffId, id), inArray(staffLessonTypes.lessonTypeId, removed)));

    // Zeiten für Angebote, die der Person nicht mehr zugeteilt sind, mit
    // wegräumen. Sonst blieben sie unsichtbar in der Datenbank liegen: die
    // Seite Verfügbarkeit zeigt nur zugeteilte Angebote, der Kalender zeigte
    // sie aber weiter an — und bei einer späteren Zuteilung wären sie
    // unbemerkt wieder aktiv geworden.
    const staleRules = await tx
      .select()
      .from(availabilityRules)
      .where(
        and(
          eq(availabilityRules.staffId, id),
          inArray(availabilityRules.lessonTypeId, removed),
        ),
      );
    // Kursserien: Termine mit Anmeldungen bleiben als einzelne Daten stehen
    // (und überstehen gleich darauf das Aufräumen, siehe unten).
    for (const rule of staleRules) await keepBookedSessions(tx, rule);
    if (staleRules.length > 0) {
      await tx
        .delete(availabilityRules)
        .where(inArray(availabilityRules.id, staleRules.map((rule) => rule.id)));
    }
    const stale = await tx
      .select({
        id: availabilityExceptions.id,
        lessonTypeId: availabilityExceptions.lessonTypeId,
        day: availabilityExceptions.day,
        startTime: availabilityExceptions.startTime,
        available: availabilityExceptions.available,
      })
      .from(availabilityExceptions)
      .where(
        and(
          eq(availabilityExceptions.staffId, id),
          inArray(availabilityExceptions.lessonTypeId, removed),
        ),
      );

    // Ein künftiger Kurstermin mit Anmeldungen bleibt stehen: sonst hätten
    // die Angemeldeten keinen Kurstermin mehr und erführen nichts. Er lässt
    // sich im Kalender über "Kurs absagen" absagen, mit Mail an alle.
    const booked = await stillAhead(tx, id);
    const bookedKeys = new Set(booked.map((row) => `${row.lessonTypeId}|${row.startsAt.toISOString()}`));
    const removable = stale
      .filter(
        (row) =>
          !row.available ||
          !bookedKeys.has(`${row.lessonTypeId}|${zurichToInstant(row.day, row.startTime.slice(0, 5)).toISOString()}`),
      )
      .map((row) => row.id);
    if (removable.length > 0) {
      await tx.delete(availabilityExceptions).where(inArray(availabilityExceptions.id, removable));
    }
  });

  await record("mitarbeiter.angebote-gesetzt", { id: admin.id, label: admin.name }, {
    id,
    anzahl: chosen.length,
  });

  revalidatePath("/team/mitarbeiter");
  revalidatePath("/buchen");
}

/**
 * Setzt MFA für eine andere Person zurück — für den Fall eines verlorenen
 * Geräts, wenn auch die Wiederherstellungscodes nicht mehr auffindbar sind.
 * Meldet die Person auf allen Geräten ab: der bisherige zweite Faktor ist
 * wertlos geworden, sie richtet ihn nach der Anmeldung neu ein.
 */
export async function resetMfaAction(formData: FormData): Promise<void> {
  const admin = await assertPermission("mitarbeiter.verwalten");

  const id = String(formData.get("id") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  // Eigenes MFA nur unter „Mein Konto“, mit Code: eine offene Sitzung allein
  // darf den zweiten Faktor nicht abwerfen können.
  if (id === admin.id) return;

  const [person] = await db
    .update(staff)
    .set({
      totpEnabled: false,
      totpSecret: null,
      totpConfirmedAt: null,
      mfaRecoveryCodes: null,
      calendarToken: newCalendarToken(),
      updatedAt: new Date(),
    })
    .where(eq(staff.id, id))
    .returning({ name: staff.name, email: staff.email });
  if (!person) return;

  await destroyAllSessions(id);
  await clearSecondFactorLimits(id);
  await record("mitarbeiter.mfa-zurueckgesetzt", { id: admin.id, label: admin.name }, { id });
  notifyAccountChange(person, "mfa-durch-administration");
  revalidatePath("/team/mitarbeiter");
}

/** Beginnt noch — oder ist ein Kurs, der noch nicht zu Ende ist. */
async function stillAhead(executor: Executor, staffId: string) {
  const now = new Date();
  const rows = await executor
    .select({ lessonTypeId: bookings.lessonTypeId, ...bookingTimes })
    .from(bookings)
    .where(
      and(
        eq(bookings.staffId, staffId),
        occupiesTime(now),
        or(gt(bookings.startsAt, now), isNotNull(bookings.secondStartsAt)),
      ),
    );
  return rows.filter((row) => row.startsAt > now || lastEnd(bookingParts(row)) > now);
}

type Session = {
  lessonType: typeof lessonTypes.$inferSelect | undefined;
  startsAt: Date;
  endsAt: Date;
  parts: SlotPart[];
  bookingIds: string[];
};

/**
 * Die künftigen Termine einer Person. Nach Angebot und exakter Startzeit
 * gruppiert: Das fasst die Anmeldungen eines Gruppenkurses zu einer Sitzung
 * zusammen.
 */
async function openSessions(staffId: string): Promise<Session[]> {
  const now = new Date();
  const [open, offers] = await Promise.all([
    db
      .select({
        id: bookings.id,
        ...bookingTimes,
        lessonTypeId: bookings.lessonTypeId,
      })
      .from(bookings)
      .where(and(eq(bookings.staffId, staffId), occupiesTime(now), gt(bookings.startsAt, now))),
    db.select().from(lessonTypes),
  ]);
  const offerById = new Map(offers.map((offer) => [offer.id, offer]));

  const sessions = new Map<string, Session>();
  for (const { id, lessonTypeId, ...times } of open) {
    const key = `${lessonTypeId}@${times.startsAt.toISOString()}`;
    const session = sessions.get(key) ?? {
      lessonType: lessonTypeId ? offerById.get(lessonTypeId) : undefined,
      startsAt: times.startsAt,
      endsAt: times.endsAt,
      parts: bookingParts(times),
      bookingIds: [],
    };
    session.bookingIds.push(id);
    sessions.set(key, session);
  }
  return [...sessions.values()];
}

/**
 * Kann diese Person die Sitzung genau so übernehmen, wie sie gebucht ist?
 * Dieselbe Prüfung wie beim Buchen. Ohne Vorlaufzeit: die schützt vor
 * kurzfristigen Online-Buchungen, dieser Termin steht ja schon.
 */
async function canTakeOver(tx: Tx, session: Session, staffId: string): Promise<boolean> {
  const { lessonType, startsAt, endsAt } = session;
  if (!lessonType) return false;
  const isCourse = lessonType.capacity > 1;
  const [slot] = await findSlots({
    // Gebucht ist die Dauer von damals, auch wenn das Angebot inzwischen
    // kürzer oder länger dauert.
    lessonType: isCourse
      ? lessonType
      : { ...lessonType, durationMinutes: Math.round((endsAt.getTime() - startsAt.getTime()) / 60_000) },
    fromDay: zurichDay(startsAt),
    days: 1,
    staffId,
    onlyAt: startsAt,
    ignoreLeadTime: true,
    executor: tx,
  });
  if (!slot || slot.seatsLeft < session.bookingIds.length) return false;
  // Bei einem Kurs gibt der Eintrag der Lehrperson Ende und Kurstage vor.
  // Weicht er ab, stünden die Angemeldeten am falschen Tag im Kursraum.
  return !isCourse || sameParts(slot.parts, session.parts);
}

/**
 * Übergibt die Sitzung an die erste Person, die sie übernehmen kann, und
 * liefert die Anzahl Termine — 0, wenn sich niemand findet.
 *
 * Geprüft wird unter derselben Sperre, unter der auch gebucht und verschoben
 * wird: sonst könnte zwischen Prüfung und Übergabe jemand genau diese Zeit
 * bei der neuen Person buchen. Umgehängt wird nur, was noch steht — eine eben
 * abgesagte oder verschobene Buchung nicht.
 */
async function handOver(session: Session, fromStaffId: string): Promise<number> {
  if (!session.lessonType) return 0;
  const candidates = await db
    .select({ id: staff.id })
    .from(staff)
    .innerJoin(staffLessonTypes, eq(staffLessonTypes.staffId, staff.id))
    .where(
      and(
        eq(staff.active, true),
        eq(staffLessonTypes.lessonTypeId, session.lessonType.id),
        ne(staff.id, fromStaffId),
      ),
    );

  for (const candidate of candidates) {
    const moved = await db.transaction(async (tx) => {
      await lockStaff(tx, [fromStaffId, candidate.id]);
      if (!(await canTakeOver(tx, session, candidate.id))) return null;
      return tx
        .update(bookings)
        .set({ staffId: candidate.id, updatedAt: new Date() })
        .where(stillInSession(session, fromStaffId))
        .returning({ id: bookings.id, customerName: bookings.customerName });
    });
    if (!moved) continue;
    if (moved.length > 0) {
      const isCourse = session.lessonType.capacity > 1;
      await notifyStaff(candidate.id, {
        kind: "uebernommen",
        lessonName: session.lessonType.name,
        customerName: isCourse ? null : moved[0].customerName,
        startsAt: [session.startsAt],
        ...(isCourse ? { participants: moved.length, parts: session.parts } : {}),
      });
    }
    return moved.length;
  }
  return 0;
}

function stillInSession(session: Session, staffId: string) {
  return and(
    inArray(bookings.id, session.bookingIds),
    eq(bookings.staffId, staffId),
    eq(bookings.startsAt, session.startsAt),
    occupiesTime(),
  );
}

/** Sagt die Sitzung ab und bittet die Kundschaft um einen neuen Termin. */
async function cancelSession(session: Session, staffId: string): Promise<number> {
  const now = new Date();
  const cancelled = await db
    .update(bookings)
    .set({ status: "abgesagt", cancelledAt: now, cancelledBy: "fahrschule", updatedAt: now })
    .where(stillInSession(session, staffId))
    .returning({
      reference: bookings.reference,
      customerName: bookings.customerName,
      customerEmail: bookings.customerEmail,
    });

  for (const entry of cancelled) {
    if (!entry.customerEmail) continue;
    try {
      await sendRebookRequest({
        to: entry.customerEmail,
        name: entry.customerName ?? "",
        reference: entry.reference,
        lessonName: session.lessonType?.name ?? "Termin",
        day: zurichDay(session.startsAt),
        time: zurichTime(session.startsAt),
      });
    } catch (error) {
      console.error("Mail zum ausgefallenen Termin konnte nicht versendet werden:", error);
    }
  }
  return cancelled.length;
}

/**
 * Löscht das Konto, sofern wirklich nichts mehr offen ist. Die Sperre hält
 * Buchungen auf, die im selben Moment noch bei dieser Person landen wollen:
 * sie stünden danach ohne Lehrperson da.
 */
async function deleteIfNothingOpen(staffId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockStaff(tx, [staffId]);
    if ((await stillAhead(tx, staffId)).length > 0) return false;
    await tx.delete(staff).where(eq(staff.id, staffId));
    return true;
  });
}

/**
 * Löscht ein Konto endgültig. Anders als "Zugang abschalten" lässt sich das
 * nicht rückgängig machen — wer die Fahrschule tatsächlich verlässt, statt
 * nur vorübergehend pausiert, gehört hier hinein.
 *
 * Künftige Termine dieser Person werden zuerst an eine andere, zur selben
 * Zeit freie und für das Angebot freigeschaltete Person übergeben. Bei einem
 * Gruppenkurs wandert die ganze Sitzung gemeinsam, nie nur einzelne
 * Anmeldungen — sonst stünde dieselbe Kursstunde bei zwei Lehrpersonen
 * gleichzeitig. Findet sich niemand, wird der Termin abgesagt und die
 * Kundschaft per Mail um einen neuen Termin gebeten.
 *
 * Mitten in einem Kurs über mehrere Tage wird nicht gelöscht: die
 * Angemeldeten haben den 1. Kurstag schon besucht, ein halber Kurs lässt sich
 * weder übergeben noch einfach absagen. Bis zum letzten Kurstag hilft "Zugang abschalten".
 */
export async function deleteStaffAction(formData: FormData): Promise<void> {
  const admin = await assertPermission("mitarbeiter.verwalten");

  const id = String(formData.get("id") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) redirect("/team/mitarbeiter?fehler=unbekanntes-konto");
  if (id === admin.id) redirect("/team/mitarbeiter?fehler=eigenes-konto");

  const [person] = await db.select().from(staff).where(eq(staff.id, id)).limit(1);
  if (!person) redirect("/team/mitarbeiter?fehler=unbekanntes-konto");

  if (await hasHalfFinishedCourse(id)) redirect("/team/mitarbeiter?fehler=kurs-laeuft");

  // Sofort abschalten, damit die Suche nach Ersatz diese Person nicht mehr
  // selbst als Kandidatin findet und sich niemand mehr anmelden kann,
  // während die Termine umgehängt werden.
  const done = await keepingOneAdmin((tx) =>
    tx
      .update(staff)
      .set({ active: false, calendarToken: newCalendarToken(), updatedAt: new Date() })
      .where(eq(staff.id, id)),
  );
  if (!done) redirect("/team/mitarbeiter?fehler=letzte-administration");
  await destroyAllSessions(id);

  let uebergeben = 0;
  let abgesagt = 0;

  // Mehrere Durchgänge: während des ersten kann noch eine Buchung eingehen,
  // deren Seite vor dem Abschalten geladen wurde.
  let deleted = false;
  for (let round = 0; round < 5 && !deleted; round += 1) {
    for (const session of await openSessions(id)) {
      const moved = await handOver(session, id);
      uebergeben += moved;
      if (moved === 0) abgesagt += await cancelSession(session, id);
    }
    deleted = await deleteIfNothingOpen(id);
  }
  // Das Konto ist dann abgeschaltet, die übrigen Termine stehen noch.
  if (!deleted) redirect("/team/mitarbeiter?fehler=termine-offen");

  await record("mitarbeiter.geloescht", { id: admin.id, label: admin.name }, {
    geloescht: person.name,
    uebergeben,
    abgesagt,
  });

  revalidatePath("/team/mitarbeiter");
  revalidatePath("/team/kalender");
  revalidatePath("/team");

  redirect(
    `/team/mitarbeiter?geloescht=${encodeURIComponent(person.name)}&uebergeben=${uebergeben}&abgesagt=${abgesagt}`,
  );
}

async function hasHalfFinishedCourse(staffId: string): Promise<boolean> {
  const now = new Date();
  return (await stillAhead(db, staffId)).some((row) => row.startsAt <= now && lastEnd(bookingParts(row)) > now);
}
