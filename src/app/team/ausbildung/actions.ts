"use server";

import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { record } from "@/lib/audit";
import { assertPermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import type { SessionUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { bookings, staff, studentEntries, students } from "@/lib/db/schema";
import { phoneFrom, rawPhoneFrom } from "@/lib/phone";
import {
  bookingForCard,
  createStudent,
  customersWithoutCard,
  isUuid,
  mayOpen,
  readCard,
  samePerson,
} from "@/lib/students";
import { STUDENT_ENTRY_KINDS, TRAINING_ITEMS } from "@/lib/training-plan";
import { isCalendarDay, isClockTime, minutesSinceMidnight, todayInZurich } from "@/lib/time";

export type CardState = {
  error?: string;
  ok?: string;
  /** Eingaben nach einem Fehler; React leert das Formular sonst. */
  values?: Record<string, string>;
};

const text = (formData: FormData, key: string, max: number) =>
  String(formData.get(key) ?? "").trim().slice(0, max);

/** Karte, die diese Person öffnen darf. Protokolliert wird nur das Kürzel, nie der Name. */
async function reachable(user: SessionUser, id: string) {
  if (!isUuid(id)) return null;
  const [row] = await db
    .select({ id: students.id, staffId: students.staffId })
    .from(students)
    .where(and(eq(students.id, id), mayOpen(user)))
    .limit(1);
  return row ?? null;
}

const NOT_FOUND: CardState = { error: "Diese Karte gibt es nicht mehr, oder sie gehört nicht zu dir." };

/** Name, Nummer, Mail und zuständige Person, geprüft. */
async function readDetails(user: SessionUser, formData: FormData) {
  const values = {
    name: text(formData, "name", 120),
    telefon: rawPhoneFrom(formData),
    email: text(formData, "email", 200),
    person: text(formData, "person", 36),
  };
  const phoneTyped = String(formData.get("telefon-nummer") ?? formData.get("telefon") ?? "").trim() !== "";
  const phone = phoneTyped ? phoneFrom(formData) : null;
  const fail = (error: string) => ({ error, values });
  if (values.name.length < 2) return fail("Bitte gib Vor- und Nachnamen ein.");
  if (phoneTyped && !phone) return fail("Bitte prüfe die Telefonnummer.");
  if (values.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) return fail("Bitte prüfe die Mailadresse.");
  if (!phone && !values.email) {
    return fail("Bitte gib eine Telefonnummer oder Mailadresse an. Daran erkennen wir spätere Termine.");
  }

  // Zuteilen darf nur, wer alle Kalender sieht; sonst ist es die eigene Karte.
  let staffId: string | null = user.id;
  if (can(user.role, "verfuegbarkeit.alle")) {
    staffId = null;
    if (values.person) {
      const [person] = isUuid(values.person)
        ? await db.select({ id: staff.id }).from(staff).where(eq(staff.id, values.person)).limit(1)
        : [];
      if (!person) return fail("Bitte wähle, wer zuständig ist.");
      staffId = person.id;
    }
  }
  return { details: { name: values.name, phone, email: values.email || null, staffId } };
}

export async function createStudentAction(_previous: CardState, formData: FormData): Promise<CardState> {
  const user = await assertPermission("kalender.ansehen");
  const read = await readDetails(user, formData);
  if (!("details" in read)) return read;

  const { id, created } = await createStudent(read.details);
  if (created) await record("ausbildungskarte.angelegt", { id: user.id, label: user.name }, { karte: id });
  // Vom Termin aus angelegt: der gehört dazu, auch wenn der Name inzwischen
  // korrigiert wurde und sich nicht mehr von selbst zuordnen lässt.
  const booking = await bookingForCard(user, text(formData, "termin", 36));
  if (booking && !booking.studentId && (created || (await reachable(user, id)))) {
    await attach(booking.id, id);
  }
  revalidatePath("/team/ausbildung");
  if (!(await reachable(user, id))) {
    return {
      error: "Für diese Person gibt es schon eine Karte bei jemand anderem im Team. Bitte wende dich an die Leitung.",
      values: { name: read.details.name, telefon: read.details.phone ?? "", email: read.details.email ?? "" },
    };
  }
  redirect(`/team/ausbildung/${id}`);
}

/** Karte aus der Liste "noch ohne Karte" sofort anlegen, ohne auf die Nacht zu warten. */
export async function createMissingAction(formData: FormData): Promise<void> {
  const user = await assertPermission("kalender.ansehen");
  const bookingId = text(formData, "termin", 36);
  const person = (await customersWithoutCard(user)).find((entry) => entry.bookingId === bookingId);
  if (person && (person.next === "nachts" || person.next === "geloescht")) {
    const { name, phone, email, staffId } = person;
    const { id, created } = await createStudent({ name, phone, email, staffId });
    if (created) await record("ausbildungskarte.angelegt", { id: user.id, label: user.name }, { karte: id });
  }
  revalidatePath("/team/ausbildung");
  revalidatePath("/team");
}

/** Weitere Termine unter derselben Schreibweise findet linkBookings danach von selbst. */
async function attach(bookingId: string, studentId: string): Promise<void> {
  await db
    .update(bookings)
    .set({ studentId })
    .where(and(eq(bookings.id, bookingId), isNull(bookings.studentId)));
}

/** "Lena" und "Lena Meier" sind dieselbe Person: Termin einer bestehenden Karte zuordnen. */
export async function linkBookingAction(formData: FormData): Promise<void> {
  const user = await assertPermission("kalender.ansehen");
  const booking = await bookingForCard(user, text(formData, "termin", 36));
  const card = await reachable(user, text(formData, "karte", 36));
  if (!booking || !card || booking.studentId) redirect("/team/ausbildung");
  await attach(booking.id, card.id);
  await record("ausbildungskarte.termin-zugeordnet", { id: user.id, label: user.name }, { karte: card.id });
  revalidatePath("/team/ausbildung");
  redirect(`/team/ausbildung/${card.id}`);
}

/** Falsch zugeordnet: dieser Termin und alle unter derselben Schreibweise lösen. */
export async function unlinkBookingAction(formData: FormData): Promise<void> {
  const user = await assertPermission("kalender.ansehen");
  const card = await reachable(user, text(formData, "karte", 36));
  const bookingId = text(formData, "termin", 36);
  if (!card || !isUuid(bookingId)) return;

  const rows = await db
    .select({
      id: bookings.id,
      name: bookings.customerName,
      phone: bookings.customerPhone,
      email: bookings.customerEmail,
    })
    .from(bookings)
    .where(eq(bookings.studentId, card.id));
  const chosen = rows.find((row) => row.id === bookingId);
  if (!chosen) return;
  const together = rows.filter((row) => row.id === bookingId || samePerson(row, chosen)).map((row) => row.id);
  await db.update(bookings).set({ studentId: null }).where(inArray(bookings.id, together));
  await record("ausbildungskarte.termin-geloest", { id: user.id, label: user.name }, {
    karte: card.id,
    anzahl: together.length,
  });
  revalidatePath(`/team/ausbildung/${card.id}`);
}

export async function updateStudentAction(_previous: CardState, formData: FormData): Promise<CardState> {
  const user = await assertPermission("kalender.ansehen");
  const card = await reachable(user, text(formData, "karte", 36));
  if (!card) return NOT_FOUND;
  const read = await readDetails(user, formData);
  if (!("details" in read)) return read;

  const { staffId, ...contact } = read.details;
  await db
    .update(students)
    // Die Vertretung darf eine Nummer korrigieren, aber nicht die Karte übernehmen.
    .set({ ...contact, ...(can(user.role, "verfuegbarkeit.alle") ? { staffId } : {}), updatedAt: new Date() })
    .where(eq(students.id, card.id));
  await record("ausbildungskarte.geaendert", { id: user.id, label: user.name }, { karte: card.id });
  revalidatePath(`/team/ausbildung/${card.id}`);
  return { ok: "Gespeichert." };
}

export async function saveNoteAction(_previous: CardState, formData: FormData): Promise<CardState> {
  const user = await assertPermission("kalender.ansehen");
  const card = await reachable(user, text(formData, "karte", 36));
  const note = text(formData, "notiz", 1000);
  if (!card) return { ...NOT_FOUND, values: { notiz: note } };
  await db
    .update(students)
    .set({ note: note || null, updatedAt: new Date() })
    .where(eq(students.id, card.id));
  revalidatePath(`/team/ausbildung/${card.id}`);
  return { ok: "Gespeichert.", values: { notiz: note } };
}

/** Ein Lernziel auf eine Stufe setzen; 0 nimmt den Eintrag zurück. */
export async function setLevelAction(studentId: string, key: string, level: number): Promise<CardState> {
  const user = await assertPermission("kalender.ansehen");
  const card = await reachable(user, String(studentId));
  if (!card) return NOT_FOUND;
  if (!TRAINING_ITEMS.some((item) => item.key === key) || ![0, 1, 2, 3].includes(level)) {
    return { error: "Das liess sich nicht speichern." };
  }
  // Nur dieses eine Lernziel: hat jemand anders die Karte auch offen, gehen
  // dessen Einträge nicht verloren.
  await db
    .update(students)
    .set({
      progress:
        level === 0
          ? sql`${students.progress} - ${key}::text`
          : sql`${students.progress} || ${JSON.stringify({ [key]: { level, day: todayInZurich() } })}::jsonb`,
      updatedAt: new Date(),
    })
    .where(eq(students.id, card.id));
  return {};
}

export async function addEntryAction(_previous: CardState, formData: FormData): Promise<CardState> {
  const user = await assertPermission("kalender.ansehen");
  const studentId = text(formData, "karte", 36);
  const values = {
    art: text(formData, "art", 20),
    tag: text(formData, "tag", 10),
    von: text(formData, "von", 5),
    bis: text(formData, "bis", 5),
    resultat: text(formData, "resultat", 20),
    lehrperson: text(formData, "lehrperson", 36),
  };
  const fail = (error: string): CardState => ({ error, values });
  const card = await readCard(user, studentId);
  if (!card) return NOT_FOUND;

  const kind = STUDENT_ENTRY_KINDS.find((entry) => entry === values.art);
  if (!kind) return fail("Bitte wähle, was du eintragen willst.");
  if (!isCalendarDay(values.tag)) return fail("Bitte wähle ein Datum.");
  if (values.tag > todayInZurich()) return fail("Das Datum liegt in der Zukunft. Eingetragen wird, was schon war.");
  if (values.tag < "2000-01-01") return fail("Bitte prüfe das Datum.");

  const exam = kind.startsWith("pruefung-");
  // Zählt aufs Wochenblatt dieser Person; für andere eintragen darf nur die Leitung.
  let taughtBy = user.id;
  if (!exam && values.lehrperson && can(user.role, "verfuegbarkeit.alle")) {
    const [person] = isUuid(values.lehrperson)
      ? await db.select({ id: staff.id }).from(staff).where(eq(staff.id, values.lehrperson)).limit(1)
      : [];
    if (!person) return fail("Bitte wähle, wer die Lektion erteilt hat.");
    taughtBy = person.id;
  }
  if (exam) {
    if (values.resultat !== "bestanden" && values.resultat !== "nicht-bestanden") {
      return fail("Bitte wähle, ob die Prüfung bestanden ist.");
    }
    if (card.exams.some((entry) => entry.kind === kind && entry.day === values.tag)) {
      return fail("Diese Prüfung steht an diesem Tag schon auf der Karte.");
    }
  } else {
    if (!isClockTime(values.von) || !isClockTime(values.bis)) return fail("Bitte gib Beginn und Ende ein.");
    const from = minutesSinceMidnight(values.von);
    const to = minutesSinceMidnight(values.bis);
    if (to <= from) return fail("Das Ende muss nach dem Beginn liegen.");
    if (to - from > 8 * 60) return fail("Mehr als acht Stunden am Stück? Bitte prüfe die Zeiten.");
    const clash = card.lessons.find(
      (lesson) =>
        lesson.day === values.tag &&
        minutesSinceMidnight(lesson.time) < to &&
        minutesSinceMidnight(lesson.endTime) > from,
    );
    if (clash) return fail(`Von ${clash.time} bis ${clash.endTime} steht an diesem Tag schon eine Lektion auf der Karte.`);
  }

  await db.insert(studentEntries).values({
    studentId: card.id,
    kind,
    day: values.tag,
    startTime: exam ? null : values.von,
    endTime: exam ? null : values.bis,
    passed: exam ? values.resultat === "bestanden" : null,
    staffId: exam ? null : taughtBy,
  });
  await record("ausbildungskarte.eintrag", { id: user.id, label: user.name }, {
    karte: card.id,
    art: kind,
    tag: values.tag,
  });
  revalidatePath(`/team/ausbildung/${card.id}`);
  return { ok: exam ? "Prüfung eingetragen." : "Lektion eingetragen." };
}

export async function deleteEntryAction(formData: FormData): Promise<void> {
  const user = await assertPermission("kalender.ansehen");
  const card = await reachable(user, text(formData, "karte", 36));
  const entryId = text(formData, "eintrag", 36);
  if (!card || !isUuid(entryId)) return;
  const [gone] = await db
    .delete(studentEntries)
    .where(and(eq(studentEntries.id, entryId), eq(studentEntries.studentId, card.id)))
    .returning({ kind: studentEntries.kind, day: studentEntries.day });
  if (gone) {
    await record("ausbildungskarte.eintrag-geloescht", { id: user.id, label: user.name }, {
      karte: card.id,
      art: gone.kind,
      tag: gone.day,
    });
  }
  revalidatePath(`/team/ausbildung/${card.id}`);
}

/** Nur für Fehler gedacht (doppelt, falsch): Karten sind zwei Jahre aufzubewahren. */
export async function deleteStudentAction(formData: FormData): Promise<void> {
  const user = await assertPermission("kalender.verwalten");
  const card = await reachable(user, text(formData, "karte", 36));
  if (card) {
    await db.transaction(async (tx) => {
      // Sonst wäre die Karte am nächsten Morgen wieder da. Nur für bisherige
      // Stunden: kommt die Person wieder, braucht sie auch wieder eine Karte.
      await tx
        .update(bookings)
        .set({ cardDeleted: true })
        .where(and(eq(bookings.studentId, card.id), lte(bookings.startsAt, new Date())));
      await tx.delete(students).where(eq(students.id, card.id));
    });
    await record("ausbildungskarte.geloescht", { id: user.id, label: user.name }, { karte: card.id });
  }
  revalidatePath("/team/ausbildung");
  redirect("/team/ausbildung");
}
