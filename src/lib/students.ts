import "server-only";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { and, asc, eq, inArray, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { can } from "./auth/permissions";
import type { SessionUser } from "./auth/session";
import { bookingTimes, isConfirmed } from "./booking";
import { bookingParts } from "./course-parts";
import { phoneKey } from "./customer-history";
import { db } from "./db";
import { bookings, lessonTypes, staff, studentEntries, students } from "./db/schema";
import { NOTHILFE_SLUG } from "./nothilfe";
import type { Executor } from "./staff-lock";
import type { Progress, StudentEntryKind } from "./training-plan";
import { formatDate, minutesSinceMidnight, todayInZurich, zurichDay, zurichToInstant } from "./time";

/**
 * So lange nach der letzten Lektion oder Prüfung bleibt eine Karte bestehen:
 * Art. 16 der Fahrlehrerverordnung verlangt zwei Jahre.
 */
export const CARD_RETENTION_MONTHS = 24;

/** Nothilfe ist kein Fahrunterricht und gehört nicht auf die Karte. */
const NOT_TRAINING = NOTHILFE_SLUG;

type Viewer = Pick<SessionUser, "id" | "role">;

// --- Wer ist dieselbe Person? ---------------------------------------------
//
// Es gibt kein Kundenkonto. Dieselbe Person ist, wer denselben Namen UND
// dieselbe Telefonnummer oder Mailadresse hat. Die Nummer allein genügt nicht:
// Geschwister buchen oft über denselben Anschluss, und deren Stunden dürfen
// nicht auf einer Karte landen.

type Identity = { name: string | null; phone: string | null; email: string | null };

const nameKey = (name: string | null) => (name ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const emailKey = (email: string | null) => (email ?? "").trim().toLowerCase();

export function samePerson(a: Identity, b: Identity): boolean {
  if (!nameKey(a.name) || nameKey(a.name) !== nameKey(b.name)) return false;
  const phone = phoneKey(a.phone);
  const email = emailKey(a.email);
  return (!!phone && phone === phoneKey(b.phone)) || (!!email && email === emailKey(b.email));
}

const sqlName = (column: SQL | AnyPgColumn) => sql`lower(regexp_replace(btrim(${column}), '\\s+', ' ', 'g'))`;
const sqlDigits = (column: SQL | AnyPgColumn) => sql`regexp_replace(${column}, '\\D', '', 'g')`;
const sqlSame = (a: { name: SQL; phone: SQL; email: SQL }, b: { name: SQL; phone: SQL; email: SQL }) => sql`(
  ${sqlName(a.name)} = ${sqlName(b.name)} and (
    (length(${sqlDigits(a.phone)}) >= 9 and right(${sqlDigits(a.phone)}, 9) = right(${sqlDigits(b.phone)}, 9))
    or (btrim(${a.email}) <> '' and lower(btrim(${a.email})) = lower(btrim(${b.email})))
  )
)`;

/**
 * Hängt Termine an die passende Karte. Läuft beim Öffnen einer Karte und vor
 * jedem Löschlauf — danach fehlt der Name, und die Stunde liesse sich nicht
 * mehr zuordnen. Bekannt ist eine Person auch unter der Schreibweise eines
 * Termins, den jemand von Hand zugeordnet hat.
 */
export async function linkBookings(studentId?: string, executor: Executor = db): Promise<void> {
  const known = { name: sql`k.name`, phone: sql`k.phone`, email: sql`k.email` };
  const booked = { name: sql`b.customer_name`, phone: sql`b.customer_phone`, email: sql`b.customer_email` };
  await executor.execute(sql`
    update bookings set student_id = m.student_id
    from (
      select distinct on (b.id) b.id as booking_id, k.id as student_id
      from bookings b
      join (
        select id, name, phone, email, created_at from students
        union all
        select s.id, l.customer_name, l.customer_phone, l.customer_email, s.created_at
        from bookings l join students s on s.id = l.student_id
        where l.anonymised_at is null
      ) k on ${sqlSame(booked, known)}
      left join lesson_types t on t.id = b.lesson_type_id
      where b.student_id is null
        and b.anonymised_at is null
        and b.status <> 'angefragt'
        and t.slug is distinct from ${NOT_TRAINING}
        ${studentId ? sql`and k.id = ${studentId}` : sql``}
      order by b.id, k.created_at
    ) m
    where bookings.id = m.booking_id and bookings.student_id is null
  `);
}

// --- Zugriff -----------------------------------------------------------------

/**
 * Leitung und Administration sehen alle Karten, Fahrlehrpersonen die eigenen
 * und jene, bei denen sie selbst eine Stunde haben: auch die Vertretung muss
 * wissen, wo jemand steht, und den Stand nachführen.
 */
export function mayOpen(viewer: Viewer): SQL | undefined {
  if (can(viewer.role, "verfuegbarkeit.alle")) return undefined;
  return or(
    eq(students.staffId, viewer.id),
    sql`exists (
      select 1 from bookings b
      where b.student_id = ${students.id} and b.staff_id = ${viewer.id} and b.status not in ('abgesagt', 'angefragt')
    )`,
  );
}

/** Der Termin, falls diese Person ihn sehen darf. */
export async function bookingForCard(viewer: Viewer, bookingId: string) {
  if (!isUuid(bookingId)) return null;
  const [row] = await db
    .select({
      id: bookings.id,
      studentId: bookings.studentId,
      staffId: bookings.staffId,
      name: bookings.customerName,
      phone: bookings.customerPhone,
      email: bookings.customerEmail,
      slug: lessonTypes.slug,
    })
    .from(bookings)
    .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
    .where(
      and(
        eq(bookings.id, bookingId),
        ne(bookings.status, "angefragt"),
        can(viewer.role, "verfuegbarkeit.alle") ? undefined : eq(bookings.staffId, viewer.id),
      ),
    )
    .limit(1);
  return row && row.slug !== NOT_TRAINING ? row : null;
}

export const isUuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

// --- Anlegen -------------------------------------------------------------------

/** Karte derselben Person, egal wer sie sehen darf: doppelte soll es nicht geben. */
export async function findStudent(person: Identity, executor: Executor = db): Promise<string | null> {
  const wanted = { name: sql`${person.name}::text`, phone: sql`${person.phone}::text`, email: sql`${person.email}::text` };
  const [row] = await executor
    .select({ id: students.id })
    .from(students)
    .where(sqlSame(wanted, { name: sql`${students.name}`, phone: sql`${students.phone}`, email: sql`${students.email}` }))
    .orderBy(asc(students.createdAt))
    .limit(1);
  return row?.id ?? null;
}

/** Karten, die auch gemeint sein könnten: gleicher Name, gleiche Nummer oder gleiche Mailadresse. */
export async function similarStudents(viewer: Viewer, person: Identity) {
  const phone = phoneKey(person.phone);
  const email = emailKey(person.email);
  return db
    .select({ id: students.id, name: students.name, phone: students.phone })
    .from(students)
    .where(
      and(
        mayOpen(viewer),
        or(
          sql`${sqlName(students.name)} = ${nameKey(person.name)}`,
          phone ? sql`right(${sqlDigits(students.phone)}, 9) = ${phone}` : undefined,
          email ? sql`lower(btrim(${students.email})) = ${email}` : undefined,
        ),
      ),
    )
    .orderBy(asc(students.name))
    .limit(5);
}

/** Legt eine Karte an und hängt die bisherigen Termine daran. Gibt es sie schon, bleibt es bei der. */
export async function createStudent(input: {
  name: string;
  phone: string | null;
  email: string | null;
  staffId: string | null;
}): Promise<{ id: string; created: boolean }> {
  return db.transaction(async (tx) => {
    // Nacheinander: ein doppelter Klick soll keine zwei Karten ergeben.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('ausbildungskarte'))`);
    const existing = await findStudent(input, tx);
    if (existing) return { id: existing, created: false };
    const [row] = await tx.insert(students).values(input).returning({ id: students.id });
    await linkBookings(row.id, tx);
    return { id: row.id, created: true };
  });
}

export type WithoutCard = {
  bookingId: string;
  staffId: string | null;
  name: string;
  phone: string | null;
  email: string | null;
  lessons: number;
  /** Ab diesem Tag sind Name und Nummer der ältesten Lektion gelöscht. */
  purgeDay: string;
  /**
   * Wie es weitergeht: "nachts" entsteht die Karte von selbst. Sonst braucht
   * es das Team: es gibt schon eine ähnliche Karte, die Karte wurde von Hand
   * gelöscht, oder Nummer und Mailadresse fehlen.
   */
  next: "nachts" | "aehnlich" | "geloescht" | "kontakt";
};

/**
 * Wer schon Fahrunterricht hatte, aber noch keine Karte hat. Ohne viewer alle
 * Personen, für den nächtlichen Lauf.
 */
export async function customersWithoutCard(viewer: Viewer | null, until = new Date()): Promise<WithoutCard[]> {
  await linkBookings();
  const rows = await db
    .select({
      bookingId: bookings.id,
      staffId: bookings.staffId,
      name: bookings.customerName,
      phone: bookings.customerPhone,
      email: bookings.customerEmail,
      purgeAfter: bookings.purgeAfter,
      cardDeleted: bookings.cardDeleted,
    })
    .from(bookings)
    .innerJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
    .where(
      and(
        isConfirmed(),
        isNull(bookings.studentId),
        isNull(bookings.anonymisedAt),
        isNull(bookings.noShowAt),
        eq(lessonTypes.capacity, 1),
        lt(bookings.startsAt, until),
        // Älteres braucht keine Karte mehr. Sonst käme eine eben abgelaufene
        // zurück, solange der Termin selbst noch einen Tag länger lesbar ist.
        sql`${bookings.startsAt} > now() - make_interval(months => ${CARD_RETENTION_MONTHS})`,
        !viewer || can(viewer.role, "verfuegbarkeit.alle") ? undefined : eq(bookings.staffId, viewer.id),
      ),
    )
    .orderBy(asc(bookings.startsAt));

  if (rows.length === 0) return [];

  const people: (Omit<WithoutCard, "next"> & { cardDeleted: boolean })[] = [];
  for (const row of rows) {
    if (!row.name) continue;
    const day = zurichDay(row.purgeAfter);
    const known = people.find((person) => samePerson(person, row));
    if (known) {
      known.lessons += 1;
      // Zuständig ist, wer die letzte Stunde gegeben hat.
      known.staffId = row.staffId;
      known.bookingId = row.bookingId;
      if (day < known.purgeDay) known.purgeDay = day;
      if (!row.cardDeleted) known.cardDeleted = false;
    } else {
      const { purgeAfter: _purgeAfter, ...person } = row;
      people.push({ ...person, name: row.name, lessons: 1, purgeDay: day });
    }
  }
  people.sort((a, b) => a.purgeDay.localeCompare(b.purgeDay));

  // Wer in dieser Liste weiter oben steht, bekommt zuerst eine Karte und zählt
  // deshalb für die Folgenden schon mit.
  const cards: Identity[] = await db
    .select({ name: students.name, phone: students.phone, email: students.email })
    .from(students);
  return people.map(({ cardDeleted, ...person }) => {
    const next = !phoneKey(person.phone) && !emailKey(person.email)
      ? "kontakt"
      : cards.some((card) => alike(card, person))
        ? "aehnlich"
        : cardDeleted
          ? "geloescht"
          : "nachts";
    if (next === "nachts") cards.push(person);
    return { ...person, next };
  });
}

/** Könnte dieselbe Person sein, ist aber nicht sicher: Tippfehler im Namen, neue Nummer oder Geschwister. */
function alike(a: Identity, b: Identity): boolean {
  const phone = phoneKey(a.phone);
  const email = emailKey(a.email);
  return (
    nameKey(a.name) === nameKey(b.name) ||
    (!!phone && phone === phoneKey(b.phone)) ||
    (!!email && email === emailKey(b.email))
  );
}

/**
 * Nachts: Karten für alle, die bis gestern ihre erste Fahrstunde hatten.
 * Nicht gleich nach der Stunde, damit bis zum Abend "nicht erschienen"
 * eingetragen werden kann. Unklare Fälle bleiben in der Liste stehen; dort
 * entscheidet das Team.
 */
export async function createDueCards(): Promise<number> {
  const midnight = zurichToInstant(todayInZurich(), "00:00");
  const due = (await customersWithoutCard(null, midnight)).filter((person) => person.next === "nachts");
  let count = 0;
  for (const { name, phone, email, staffId } of due) {
    try {
      const { created } = await createStudent({ name, phone, email, staffId });
      if (created) count += 1;
    } catch (error) {
      // Eine einzelne Karte darf den Löschlauf danach nicht aufhalten.
      console.error("Ausbildungskarte konnte nicht angelegt werden:", error);
    }
  }
  return count;
}

// --- Lesen -----------------------------------------------------------------------

export type StudentRow = {
  id: string;
  name: string;
  phone: string | null;
  staffName: string | null;
  progress: Progress;
  lessons: number;
  lastDay: string | null;
  nextAt: Date | null;
  /** Praktische Prüfung bestanden. */
  done: boolean;
};

export async function listStudents(viewer: Viewer): Promise<StudentRow[]> {
  await linkBookings();
  const now = new Date();
  const rows = await db
    .select({
      id: students.id,
      name: students.name,
      phone: students.phone,
      staffName: staff.name,
      progress: students.progress,
    })
    .from(students)
    .leftJoin(staff, eq(staff.id, students.staffId))
    .where(mayOpen(viewer))
    .orderBy(asc(sql`lower(${students.name})`));
  if (rows.length === 0) return [];

  const ids = rows.map((row) => row.id);
  const [booked, entered] = await Promise.all([
    db
      .select({
        studentId: bookings.studentId,
        given: sql<number>`(count(*) filter (where ${bookings.endsAt} <= ${now}))::int`,
        last: sql`max(${bookings.startsAt}) filter (where ${bookings.endsAt} <= ${now})`.mapWith(bookings.startsAt),
        next: sql`min(${bookings.startsAt}) filter (where ${bookings.startsAt} > ${now})`.mapWith(bookings.startsAt),
      })
      .from(bookings)
      .innerJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
      .where(
        and(
          inArray(bookings.studentId, ids),
          isConfirmed(),
          isNull(bookings.noShowAt),
          eq(lessonTypes.capacity, 1),
        ),
      )
      .groupBy(bookings.studentId),
    db
      .select({
        studentId: studentEntries.studentId,
        kind: studentEntries.kind,
        day: studentEntries.day,
        passed: studentEntries.passed,
      })
      .from(studentEntries)
      .where(inArray(studentEntries.studentId, ids)),
  ]);

  return rows.map((row) => {
    const own = booked.find((entry) => entry.studentId === row.id);
    const entries = entered.filter((entry) => entry.studentId === row.id);
    const practical = entries.filter((entry) => entry.kind === "praxis");
    const days = [...practical.map((entry) => entry.day), ...(own?.last ? [zurichDay(own.last)] : [])].sort();
    return {
      ...row,
      lessons: (own?.given ?? 0) + practical.length,
      lastDay: days.at(-1) ?? null,
      nextAt: own?.next ?? null,
      done: entries.some((entry) => entry.kind === "pruefung-praxis" && entry.passed),
    };
  });
}

export type CardLesson = {
  key: string;
  kind: "praxis" | "theorie";
  label: string;
  day: string;
  time: string;
  endTime: string;
  minutes: number;
  staffName: string | null;
  /** Schon vorbei; sonst geplant. */
  given: boolean;
  /** Von Hand nachgetragen, lässt sich hier löschen. */
  entryId: string | null;
  /** Von Hand zugeordneter Termin, lässt sich wieder lösen. */
  unlinkId: string | null;
};

export type Card = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  staffId: string | null;
  staffName: string | null;
  note: string | null;
  progress: Progress;
  createdAt: Date;
  lessons: CardLesson[];
  exams: { id: string; kind: StudentEntryKind; day: string; passed: boolean }[];
};

export async function readCard(viewer: Viewer, id: string): Promise<Card | null> {
  if (!isUuid(id)) return null;
  await linkBookings(id);
  const [student] = await db
    .select({
      id: students.id,
      name: students.name,
      phone: students.phone,
      email: students.email,
      staffId: students.staffId,
      staffName: staff.name,
      note: students.note,
      progress: students.progress,
      createdAt: students.createdAt,
    })
    .from(students)
    .leftJoin(staff, eq(staff.id, students.staffId))
    .where(and(eq(students.id, id), mayOpen(viewer)))
    .limit(1);
  if (!student) return null;

  const [booked, entries] = await Promise.all([
    db
      .select({
        id: bookings.id,
        ...bookingTimes,
        name: bookings.customerName,
        phone: bookings.customerPhone,
        email: bookings.customerEmail,
        lessonName: lessonTypes.name,
        capacity: lessonTypes.capacity,
        staffName: staff.name,
      })
      .from(bookings)
      .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
      .leftJoin(staff, eq(staff.id, bookings.staffId))
      .where(and(eq(bookings.studentId, id), isConfirmed(), isNull(bookings.noShowAt))),
    db
      .select({
        id: studentEntries.id,
        kind: studentEntries.kind,
        day: studentEntries.day,
        startTime: studentEntries.startTime,
        endTime: studentEntries.endTime,
        passed: studentEntries.passed,
        staffName: staff.name,
      })
      .from(studentEntries)
      .leftJoin(staff, eq(staff.id, studentEntries.staffId))
      .where(eq(studentEntries.studentId, id)),
  ]);

  const now = new Date();
  const lessons: CardLesson[] = booked.flatMap((row) =>
    bookingParts(row).map((part, index, parts) => ({
      key: `${row.id}-${index}`,
      // Kurse sind Theorie (VKU), alles andere findet im Auto statt.
      kind: (row.capacity ?? 1) > 1 ? ("theorie" as const) : ("praxis" as const),
      label: `${row.lessonName ?? "Fahrstunde"}${parts.length > 1 ? `, ${index + 1}. Kurstag` : ""}`,
      day: part.day,
      time: part.time,
      endTime: part.endTime,
      minutes: Math.round((part.endsAt.getTime() - part.startsAt.getTime()) / 60_000),
      staffName: row.staffName,
      given: part.endsAt <= now,
      entryId: null,
      unlinkId: row.name && !samePerson(row, student) ? row.id : null,
    })),
  );
  for (const entry of entries) {
    if ((entry.kind !== "praxis" && entry.kind !== "theorie") || !entry.startTime || !entry.endTime) continue;
    const time = entry.startTime.slice(0, 5);
    const endTime = entry.endTime.slice(0, 5);
    lessons.push({
      key: entry.id,
      kind: entry.kind,
      label: entry.kind === "praxis" ? "Fahrstunde" : "Theorie",
      day: entry.day,
      time,
      endTime,
      minutes: minutesSinceMidnight(endTime) - minutesSinceMidnight(time),
      staffName: entry.staffName,
      given: zurichToInstant(entry.day, endTime) <= now,
      entryId: entry.id,
      unlinkId: null,
    });
  }
  lessons.sort((a, b) => `${b.day} ${b.time}`.localeCompare(`${a.day} ${a.time}`));

  return {
    ...student,
    lessons,
    exams: entries
      .filter((entry) => entry.kind.startsWith("pruefung-"))
      .map((entry) => ({ id: entry.id, kind: entry.kind, day: entry.day, passed: !!entry.passed }))
      .sort((a, b) => b.day.localeCompare(a.day)),
  };
}

/** Anzahl und Dauer der erteilten Lektionen. */
export function totals(lessons: CardLesson[], kind: CardLesson["kind"]) {
  const given = lessons.filter((lesson) => lesson.given && lesson.kind === kind);
  return { count: given.length, minutes: given.reduce((sum, lesson) => sum + lesson.minutes, 0) };
}

export const EXAM_LABEL: Partial<Record<StudentEntryKind, string>> = {
  "pruefung-theorie": "Theorieprüfung",
  "pruefung-praxis": "Praktische Prüfung",
};

export const lessonWhen = (lesson: Pick<CardLesson, "day" | "time" | "endTime">) =>
  `${formatDate(lesson.day)}, ${lesson.time}–${lesson.endTime}`;

// --- Löschen ---------------------------------------------------------------------

/**
 * Karten nach Ablauf der zwei Jahre löschen, gerechnet ab der letzten Lektion
 * oder Prüfung. Die Termine selbst bleiben als namenlose Zeilen stehen.
 */
export async function deleteExpiredStudents(): Promise<number> {
  const gone = await db
    .delete(students)
    .where(
      sql`greatest(
        ${students.createdAt},
        (select max(b.starts_at) from bookings b where b.student_id = ${students.id} and b.status <> 'abgesagt'),
        (select max(e.day)::timestamptz from student_entries e where e.student_id = ${students.id})
      ) < now() - make_interval(months => ${CARD_RETENTION_MONTHS})`,
    )
    .returning({ id: students.id });
  return gone.length;
}
