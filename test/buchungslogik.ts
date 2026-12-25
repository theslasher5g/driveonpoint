/**
 * Prüfstand für die Buchungs- und Kalenderlogik.
 *
 * Aufruf: npm run pruefen:buchung
 *
 * Spielt die Fälle durch, die im Alltag wehtun: eine belegte Fahrstunde muss
 * verschwinden, ein Kurs muss seine Plätze runterzählen, und niemand darf zur
 * selben Zeit im Auto und im Kursraum stehen.
 *
 * ACHTUNG: schreibt in die Datenbank, auf die DATABASE_URL zeigt — er legt
 * eine Testperson, Verfügbarkeiten und Buchungen an und löscht sie am Ende
 * wieder. Nur gegen eine Entwicklungsdatenbank laufen lassen, niemals gegen
 * den laufenden Betrieb. Bei NODE_ENV=production bricht er von selbst ab.
 */
import { bookingsDuringAbsence } from "@/lib/absence-conflicts";
import { bookingColumns, bookingParts, expandByDay, partsOf, sessionColumns } from "@/lib/course-parts";
import { TESTKURS, testkursAnlegen, testkursLoeschen } from "./testkurs";
import { and, eq, gte, inArray, like } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  availabilityExceptions,
  availabilityRules,
  bookings,
  lessonTypes,
  reviewRequests,
  staff,
  staffLessonTypes,
  systemChecks,
  waitlistEntries,
} from "@/lib/db/schema";
import { randomBytes } from "node:crypto";
import { accountingReport } from "@/lib/accounting";
import { createBooking, findSlots, lessonTypeBySlug, mayFallBetween, moveBooking, newConfirmToken } from "@/lib/booking";
import { markError, markOk } from "@/lib/checks";
import { cancelCourseSession } from "@/lib/course-cancel";
import { keepBookedSessions } from "@/lib/course-dates";
import { courseShape, moveCourseSession } from "@/lib/course-move";
import { ipFromHeaders, networkKey } from "@/lib/ip";
import { customerHistories, describeHistory } from "@/lib/customer-history";
import { describeRule, occurrences, ruleAppliesOn } from "@/lib/availability-rules";
import { currentProblems } from "@/lib/monitoring";
import { offeringGap, shouldAlert } from "@/lib/offering-gaps";
import { requestReviews } from "@/lib/reviews";
import { deleteExpiredRequests, sendCourseDayReminders, sendDueReminders } from "@/lib/reminders";
import { addDays, todayInZurich, zurichDay, zurichTime, zurichToInstant, zurichWeekday } from "@/lib/time";
import { fullCourseSessions, isSessionFull, notifyWaitlist, removeFromWaitlist } from "@/lib/waitlist";

const MARK = "PRUEFSTAND";
let failures = 0;
const startedAt = new Date();

/** Alles, was der Lauf angelegt hat — auch auf bestehenden Konten. */
const createdRules: string[] = [];
const createdCourseDates: string[] = [];
const createdOfferings: { staffId: string; lessonTypeId: string }[] = [];

async function addRule(staffId: string, lessonTypeId: string, weekday: number, from: string, to: string) {
  const [row] = await db
    .insert(availabilityRules)
    .values({ staffId, lessonTypeId, weekday, startTime: from, endTime: to })
    .returning({ id: availabilityRules.id });
  createdRules.push(row.id);
}

/** Kurse laufen über einzelne Kurstermine, nicht über Wochenregeln. */
async function addCourseDate(staffId: string, lessonTypeId: string, day: string, from: string, to: string) {
  const [row] = await db
    .insert(availabilityExceptions)
    .values({ staffId, lessonTypeId, day, startTime: from, endTime: to, available: true })
    .returning({ id: availabilityExceptions.id });
  createdCourseDates.push(row.id);
}

/** Merkt sich die Zuordnung nur, wenn sie hier wirklich neu entstanden ist. */
async function addOffering(staffId: string, lessonTypeId: string) {
  const inserted = await db
    .insert(staffLessonTypes)
    .values({ staffId, lessonTypeId })
    .onConflictDoNothing()
    .returning({ staffId: staffLessonTypes.staffId });
  if (inserted.length > 0) createdOfferings.push({ staffId, lessonTypeId });
}

function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "  OK  " : " FEHL "} ${label}\n         erwartet: ${JSON.stringify(expected)}  tatsächlich: ${JSON.stringify(actual)}`);
}

function note(label: string, value: unknown) {
  console.log(`  ..    ${label}: ${JSON.stringify(value)}`);
}

async function cleanup() {
  await db.delete(bookings).where(like(bookings.customerName, `${MARK}%`));
  await db.delete(waitlistEntries).where(like(waitlistEntries.name, `${MARK}%`));

  // Jede Adresse wird nur einmal um eine Bewertung gebeten, auch über das
  // Löschen der Buchung hinaus — der nächste Lauf fände sie sonst schon gefragt.
  await db.delete(reviewRequests).where(gte(reviewRequests.requestedAt, startedAt));

  // Regeln und Zuordnungen, die der Lauf auf bestehenden Konten angelegt hat.
  if (createdRules.length > 0) {
    await db.delete(availabilityRules).where(inArray(availabilityRules.id, createdRules));
    createdRules.length = 0;
  }
  if (createdCourseDates.length > 0) {
    await db.delete(availabilityExceptions).where(inArray(availabilityExceptions.id, createdCourseDates));
    createdCourseDates.length = 0;
  }
  for (const entry of createdOfferings) {
    await db
      .delete(staffLessonTypes)
      .where(
        and(
          eq(staffLessonTypes.staffId, entry.staffId),
          eq(staffLessonTypes.lessonTypeId, entry.lessonTypeId),
        ),
      );
  }
  createdOfferings.length = 0;

  await db.delete(lessonTypes).where(like(lessonTypes.slug, "pruefstand-%"));

  const testStaff = await db.select({ id: staff.id }).from(staff).where(like(staff.name, `${MARK}%`));
  const ids = testStaff.map((row) => row.id);
  if (ids.length > 0) {
    await db.delete(availabilityRules).where(inArray(availabilityRules.staffId, ids));
    await db.delete(staffLessonTypes).where(inArray(staffLessonTypes.staffId, ids));
    await db.delete(staff).where(inArray(staff.id, ids));
  }
  await testkursLoeschen();
}

async function book(
  slug: string,
  staffId: string,
  startsAt: Date,
  who: string,
): Promise<{ ok: boolean; message: string }> {
  const lessonType = (await lessonTypeBySlug(slug))!;
  const result = await createBooking({
    lessonType,
    staffId,
    startsAt,
    customerName: `${MARK} ${who}`,
    customerEmail: "",
    customerPhone: "079 000 00 00",
    customerNote: undefined,
    priceRappen: lessonType.priceRappen,
    promotionLabel: null,
    retentionDays: 30,
  });
  return "error" in result
    ? { ok: false, message: result.error }
    : { ok: true, message: result.reference };
}

async function main() {
  if (process.env.NODE_ENV === "production") {
    console.error(
      "Der Prüfstand legt Testdaten an und läuft deshalb nicht mit NODE_ENV=production.",
    );
    process.exit(1);
  }

  await cleanup();

  // --- Testpersonen und Testtermine ------------------------------------
  // Eigene Testpersonen statt bestehender Konten: sonst hängt das Ergebnis
  // davon ab, welche Zeiten in der Datenbank schon eingetragen sind.
  const [personA] = await db
    .insert(staff)
    .values({
      name: `${MARK} Erstperson`,
      email: `${MARK.toLowerCase()}-a@example.invalid`,
      passwordHash: "x",
      calendarToken: `${MARK}-token-a`,
      role: "bearbeiter",
    })
    .returning({ id: staff.id });
  const [personB] = await db
    .insert(staff)
    .values({
      name: `${MARK} Zweitperson`,
      email: `${MARK.toLowerCase()}-b@example.invalid`,
      passwordHash: "x",
      calendarToken: `${MARK}-token-b`,
      role: "bearbeiter",
    })
    .returning({ id: staff.id });

  const fahrstunde = (await lessonTypeBySlug("fahrstunde"))!;
  const vku = await testkursAnlegen();

  // Ein Tag weit genug in der Zukunft, damit die Vorlaufzeiten (24 h / 48 h)
  // keine Termine wegschneiden.
  // Ausserdem ein Tag, an dem niemand sonst Fahrstunden-Zeiten eingetragen
  // hat — die Abfragen unten schauen über alle Personen.
  const busyWeekdays = new Set(
    (
      await db
        .select({ weekday: availabilityRules.weekday })
        .from(availabilityRules)
        .where(eq(availabilityRules.lessonTypeId, fahrstunde.id))
    ).map((row) => row.weekday),
  );
  let day = addDays(todayInZurich(), 10);
  for (let step = 0; step < 7 && busyWeekdays.has(zurichWeekday(day)); step += 1) {
    day = addDays(day, 1);
  }
  const weekday = zurichWeekday(day);

  // Beide Personen bieten beide Angebote an.
  for (const id of [personA.id, personB.id]) {
    for (const type of [fahrstunde, vku]) {
      await addOffering(id, type.id);
    }
  }

  console.log(`\nTesttag: ${day} (Wochentag ${weekday})\n`);

  // ===================================================================
  console.log("SZENARIO A — Fahrstunde, nur eine Person verfügbar");
  // ===================================================================
  await addRule(personA.id, fahrstunde.id, weekday, "08:00", "12:00");

  let slots = await findSlots({ lessonType: fahrstunde, fromDay: day, days: 1 });
  note("freie Zeiten vorher", slots.map((s) => s.time));
  check("vier Termine im Fenster 08:00–12:00", slots.map((s) => s.time), ["08:00", "09:00", "10:00", "11:00"]);

  const nine = slots.find((s) => s.time === "09:00")!;
  const bookedA = await book("fahrstunde", personA.id, nine.startsAt, "A1");
  check("Buchung 09:00 gelingt", bookedA.ok, true);

  slots = await findSlots({ lessonType: fahrstunde, fromDay: day, days: 1 });
  note("freie Zeiten nachher", slots.map((s) => s.time));
  check("09:00 ist weg", slots.some((s) => s.time === "09:00"), false);
  check("08:00 bleibt (Puffer davor reicht)", slots.some((s) => s.time === "08:00"), true);
  check("10:00 bleibt", slots.some((s) => s.time === "10:00"), true);

  const doubleBook = await book("fahrstunde", personA.id, nine.startsAt, "A2");
  check("zweite Buchung auf 09:00 wird abgewiesen", doubleBook.ok, false);

  // ===================================================================
  console.log("\nSZENARIO B — Fahrstunde, zweite Person verfügbar");
  // ===================================================================
  await addRule(personB.id, fahrstunde.id, weekday, "08:00", "12:00");

  slots = await findSlots({ lessonType: fahrstunde, fromDay: day, days: 1 });
  const nineAgain = slots.find((s) => s.time === "09:00");
  check("09:00 ist wieder frei, weil Person B kann", nineAgain !== undefined, true);
  check("dafür ist nur noch Person B eingetragen", nineAgain?.staffIds, [personB.id]);

  const bookedB = await book("fahrstunde", personB.id, nineAgain!.startsAt, "B1");
  check("Buchung 09:00 bei Person B gelingt", bookedB.ok, true);

  slots = await findSlots({ lessonType: fahrstunde, fromDay: day, days: 1 });
  check("09:00 ist jetzt endgültig weg", slots.some((s) => s.time === "09:00"), false);

  // ===================================================================
  console.log("\nSZENARIO C — VKU, mehrere Plätze");
  // ===================================================================
  await addCourseDate(personA.id, vku.id, day, "18:00", "21:00");

  let vkuSlots = await findSlots({ lessonType: vku, fromDay: day, days: 1 });
  check("genau ein Kurstermin (18:00)", vkuSlots.map((s) => s.time), ["18:00"]);
  check(`${vku.capacity} freie Plätze`, vkuSlots[0]?.seatsLeft, vku.capacity);

  const kurs = vkuSlots[0];
  await book(TESTKURS, personA.id, kurs.startsAt, "V1");
  vkuSlots = await findSlots({ lessonType: vku, fromDay: day, days: 1 });
  check("nach einer Anmeldung ein Platz weniger", vkuSlots[0]?.seatsLeft, vku.capacity - 1);

  for (let i = 2; i <= vku.capacity; i += 1) {
    const result = await book(TESTKURS, personA.id, kurs.startsAt, `V${i}`);
    if (!result.ok) console.log(`         Anmeldung ${i} abgewiesen: ${result.message}`);
  }

  vkuSlots = await findSlots({ lessonType: vku, fromDay: day, days: 1 });
  check("ausgebuchter Kurs verschwindet", vkuSlots.length, 0);

  const overbook = await book(TESTKURS, personA.id, kurs.startsAt, "V-zuviel");
  check("Anmeldung über die Kapazität hinaus wird abgewiesen", overbook.ok, false);

  // ===================================================================
  console.log("\nSZENARIO D — Kollision zwischen den Angeboten");
  // ===================================================================
  // Person B: Fahrstunde-Fenster, das das VKU-Fenster überlappt.
  await addRule(personB.id, fahrstunde.id, weekday, "18:00", "21:00");
  await addCourseDate(personB.id, vku.id, day, "18:00", "21:00");

  const fahrAbends = await findSlots({ lessonType: fahrstunde, fromDay: day, days: 1, staffId: personB.id });
  check(
    "geplanter Kurstermin sperrt die Fahrstunde, auch ohne Anmeldung",
    fahrAbends.some((s) => s.time === "18:00"),
    false,
  );
  // Direkt angelegt, ohne findSlots — etwa ein Termin aus der Zeit, bevor
  // der Kurstermin eingetragen war.
  const sechs = { startsAt: zurichToInstant(day, "18:00") };
  const fahrBooked = await book("fahrstunde", personB.id, sechs.startsAt, "D-fahrstunde");
  check("Fahrstunde um 18:00 bei Person B gebucht", fahrBooked.ok, true);

  const vkuTrotzFahrstunde = await findSlots({ lessonType: vku, fromDay: day, days: 1, staffId: personB.id });
  note("VKU-Termine für Person B trotz Fahrstunde um 18:00", vkuTrotzFahrstunde.map((s) => `${s.time} (${s.seatsLeft} Plätze)`));
  check(
    "VKU um 18:00 darf NICHT angeboten werden, Person B fährt da schon",
    vkuTrotzFahrstunde.some((s) => s.time === "18:00"),
    false,
  );

  const vkuDoppel = await book(TESTKURS, personB.id, sechs.startsAt, "D-vku");
  check(
    "VKU-Anmeldung auf die belegte Zeit muss abgewiesen werden",
    vkuDoppel.ok,
    false,
  );

  // ===================================================================
  console.log("\nSZENARIO E — Gegenrichtung: Kurs belegt, Fahrstunde gesperrt");
  // ===================================================================
  // Person A hat morgens Fahrstunden und abends VKU. Der Kurs 18:00–21:00
  // muss die Fahrstunden am Abend sperren.
  await addRule(personA.id, fahrstunde.id, weekday, "18:00", "22:00");

  // Eigener Tag, damit die ausgebuchten Kurse aus Szenario C nicht stören.
  const tagE = addDays(day, 7);
  await addCourseDate(personA.id, vku.id, tagE, "18:00", "21:00");

  const vorKurs = await findSlots({ lessonType: fahrstunde, fromDay: tagE, days: 1, staffId: personA.id });
  const abendsVorher = vorKurs.filter((s) => s.time >= "18:00").map((s) => s.time);
  note("Fahrstunden abends, bevor sich jemand angemeldet hat", abendsVorher);
  check(
    "schon der geplante Kurstermin sperrt die Fahrstunden bis Kursende",
    abendsVorher.filter((t) => t < "21:00").length,
    0,
  );

  const kursA = (await findSlots({ lessonType: vku, fromDay: tagE, days: 1, staffId: personA.id }))[0];
  check("Kurstermin für Person A vorhanden", kursA?.time, "18:00");
  await book(TESTKURS, personA.id, kursA.startsAt, "E1");

  const nachKurs = await findSlots({ lessonType: fahrstunde, fromDay: tagE, days: 1, staffId: personA.id });
  const abends = nachKurs.filter((s) => s.time >= "18:00").map((s) => s.time);
  note("Fahrstunden abends, nachdem der Kurs steht", abends);
  check("kein Fahrstundentermin während des Kurses 18:00–21:00", abends.filter((t) => t < "21:00").length, 0);

  const fahrImKurs = await book("fahrstunde", personA.id, kursA.startsAt, "E2");
  check("Fahrstunde mitten im Kurs wird abgewiesen", fahrImKurs.ok, false);

  // ===================================================================
  console.log("\nSZENARIO F — zwei Kurse hintereinander");
  // ===================================================================
  const nothilfe = (await lessonTypeBySlug("nothilfekurs"))!;
  await addOffering(personB.id, nothilfe.id);
  const tagZwei = addDays(day, 7);
  await addCourseDate(personB.id, nothilfe.id, tagZwei, "08:00", "13:00");
  const nothilfeSlot = (await findSlots({ lessonType: nothilfe, fromDay: tagZwei, days: 1, staffId: personB.id }))[0];
  check("Nothilfekurs-Termin vorhanden", nothilfeSlot?.time, "08:00");
  const n1 = await book("nothilfekurs", personB.id, nothilfeSlot.startsAt, "F1");
  check("erste Anmeldung zum Nothilfekurs gelingt", n1.ok, true);

  // Direkt anschliessender Kurs (13:00–18:00) darf nicht als Überschneidung gelten.
  const anschluss = new Date(nothilfeSlot.startsAt.getTime() + nothilfe.durationMinutes * 60_000);
  const n2 = await book("nothilfekurs", personB.id, anschluss, "F2");
  check("direkt anschliessender Kurs ist keine Überschneidung", n2.ok, true);

  // ===================================================================
  console.log("\nSZENARIO G — Pause gilt auch in der letzten Prüfung beim Speichern");
  // ===================================================================
  // 09:00–09:45 steht bei Person A, danach 15 Minuten Pause. Zwei gleichzeitige
  // Anfragen sehen beide dieselbe freie Liste; createBooking muss den Termin
  // in der Pause selbst abweisen, nicht nur findSlots.
  const inPause = new Date(nine.startsAt.getTime() + 50 * 60_000);
  const g1 = await book("fahrstunde", personA.id, inPause, "G1");
  check("Fahrstunde um 09:50 (in der Pause) wird abgewiesen", g1.ok, false);
  const nachPause = new Date(nine.startsAt.getTime() + 60 * 60_000);
  const g2 = await book("fahrstunde", personA.id, nachPause, "G2");
  check("Fahrstunde um 10:00 (nach der Pause) gelingt", g2.ok, true);

  // ===================================================================
  console.log("\nSZENARIO H — Vorlaufzeit gilt online, nicht beim Erfassen im Team");
  // ===================================================================
  const heute = todayInZurich();
  const morgen = addDays(heute, 1);
  await addRule(personB.id, fahrstunde.id, zurichWeekday(heute), "00:00", "23:45");
  await addRule(personB.id, fahrstunde.id, zurichWeekday(morgen), "00:00", "23:45");
  const online = await findSlots({ lessonType: fahrstunde, fromDay: heute, days: 2, staffId: personB.id });
  const team = await findSlots({
    lessonType: fahrstunde,
    fromDay: heute,
    days: 2,
    staffId: personB.id,
    ignoreLeadTime: true,
  });
  note("online / im Team", [online.length, team.length]);
  check("im Team sind kurzfristigere Zeiten wählbar", team.length > online.length, true);
  check(
    "auch im Team nichts in der Vergangenheit",
    team.every((slot) => slot.startsAt.getTime() > Date.now()),
    true,
  );

  // ===================================================================
  console.log("\nSZENARIO I — Unbestätigte Online-Buchung hält den Platz nur bis zur Frist");
  // ===================================================================
  const tagI = addDays(todayInZurich(), 12);
  await addRule(personA.id, fahrstunde.id, zurichWeekday(tagI), "14:00", "16:00");
  const freiI = () =>
    findSlots({ lessonType: fahrstunde, fromDay: tagI, days: 1, staffId: personA.id }).then(
      (list) => list.some((slot) => slot.time === "14:00"),
    );
  const slotI = (await findSlots({ lessonType: fahrstunde, fromDay: tagI, days: 1, staffId: personA.id })).find(
    (slot) => slot.time === "14:00",
  )!;
  check("14:00 ist anfangs frei", Boolean(slotI), true);

  const tokenI = newConfirmToken();
  const anfrage = await createBooking({
    lessonType: fahrstunde,
    staffId: personA.id,
    startsAt: slotI.startsAt,
    customerName: `${MARK} I1`,
    customerEmail: "pruefstand@example.invalid",
    customerPhone: "079 000 00 00",
    priceRappen: fahrstunde.priceRappen,
    retentionDays: 30,
    confirmation: { token: tokenI, expiresAt: new Date(Date.now() + 60 * 60_000) },
  });
  check("unbestätigte Buchung wird angelegt", "error" in anfrage, false);
  check("solange die Frist läuft, ist 14:00 belegt", await freiI(), false);
  check("zweite Buchung auf 14:00 wird abgewiesen", (await book("fahrstunde", personA.id, slotI.startsAt, "I2")).ok, false);

  await db
    .update(bookings)
    // Frist samt der Luft danach abgelaufen (siehe occupiesTime).
    .set({ confirmExpiresAt: new Date(Date.now() - 6 * 60_000) })
    .where(eq(bookings.confirmToken, tokenI));
  check("nach Ablauf der Frist ist 14:00 wieder frei", await freiI(), true);
  check("jemand anders bekommt den Platz", (await book("fahrstunde", personA.id, slotI.startsAt, "I3")).ok, true);

  await deleteExpiredRequests();
  const rest = await db.select({ id: bookings.id }).from(bookings).where(eq(bookings.confirmToken, tokenI));
  check("verfallene Anfrage ist gelöscht", rest.length, 0);

  // ===================================================================
  console.log("\nSZENARIO J — Erinnerung und Nicht-erschienen in der Buchhaltung");
  // ===================================================================
  const HOUR = 60 * 60_000;
  const now = Date.now();
  async function insert(who: string, startsIn: number, extra: Partial<typeof bookings.$inferInsert>) {
    const startsAt = new Date(now + startsIn);
    const [row] = await db
      .insert(bookings)
      .values({
        reference: `PRF-${randomBytes(3).toString("hex").toUpperCase()}`,
        cancelToken: randomBytes(24).toString("base64url"),
        staffId: personB.id,
        lessonTypeId: fahrstunde.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 45 * 60_000),
        status: "bestaetigt",
        customerName: `${MARK} ${who}`,
        customerEmail: "pruefstand@example.invalid",
        customerPhone: "079 000 00 00",
        priceRappen: 9500,
        purgeAfter: new Date(now + 40 * 24 * HOUR),
        ...extra,
      })
      .returning({ id: bookings.id, reference: bookings.reference, startsAt: bookings.startsAt });
    return row;
  }

  const faellig = await insert("J1", 28 * HOUR, { confirmedAt: new Date(now - 48 * HOUR) });
  const frisch = await insert("J2", 28 * HOUR + 60 * 60_000, { confirmedAt: new Date(now - HOUR) });
  const zuNah = await insert("J3", 20 * HOUR, { confirmedAt: new Date(now - 48 * HOUR) });
  const reminded = async (id: string) =>
    (await db.select({ at: bookings.reminderSentAt }).from(bookings).where(eq(bookings.id, id)))[0].at !== null;

  if (process.env.SMTP_HOST) {
    await sendDueReminders();
    check("Erinnerung für Termin in 28 h", await reminded(faellig.id), true);
    check("keine Erinnerung direkt nach der Bestätigung", await reminded(frisch.id), false);
    check("keine Erinnerung unter 24 h", await reminded(zuNah.id), false);
    check("zweiter Lauf schickt nichts doppelt", await sendDueReminders(), 0);
  } else {
    note("Erinnerungen übersprungen", "SMTP_HOST nicht gesetzt — ohne Mailversand nicht prüfbar");
  }

  const verpasst = await insert("J4", -3 * HOUR, { confirmedAt: new Date(now - 48 * HOUR), noShowAt: new Date() });
  const erschienen = await insert("J5", -4 * HOUR, { confirmedAt: new Date(now - 48 * HOUR) });
  const nieBestaetigt = await insert("J6", -5 * HOUR, {
    status: "angefragt",
    confirmToken: newConfirmToken(),
    confirmExpiresAt: new Date(now - 6 * HOUR),
  });
  const tagJ = zurichDay(verpasst.startsAt);
  const bericht = await accountingReport(Number(tagJ.slice(0, 4)), Number(tagJ.slice(5, 7)));
  const inUmsatz = (ref: string) => bericht.rows.some((row) => row.reference === ref);
  const ausfall = bericht.chargeable.find((row) => row.reference === verpasst.reference);
  check("nicht erschienen: nicht im Umsatz", inUmsatz(verpasst.reference), false);
  check("nicht erschienen: als verrechenbarer Ausfall", ausfall?.reason, "Nicht erschienen");
  check("erschienen: im Umsatz", inUmsatz(erschienen.reference), true);
  check(
    "nie bestätigt: weder Umsatz noch Ausfall",
    inUmsatz(nieBestaetigt.reference) || bericht.chargeable.some((row) => row.reference === nieBestaetigt.reference),
    false,
  );

  // ===================================================================
  console.log("\nSZENARIO L — Warteliste für einen vollen Kurs");
  // ===================================================================
  const tagL = addDays(todayInZurich(), 18);
  await addCourseDate(personA.id, vku.id, tagL, "18:00", "21:00");
  const kursL = (await findSlots({ lessonType: vku, fromDay: tagL, days: 1, staffId: personA.id })).find(
    (slot) => slot.time === "18:00",
  )!;
  check("Kurstermin ist buchbar", kursL !== undefined, true);
  check("noch nicht ausgebucht", await isSessionFull(vku, tagL, "18:00"), false);
  const plaetze = kursL.seatsLeft;
  for (let index = 0; index < plaetze; index += 1) {
    await book(TESTKURS, personA.id, kursL.startsAt, `L${index + 1}`);
  }
  const vollL = await fullCourseSessions(vku, tagL, 1);
  check("voller Kurs erscheint als ausgebucht", vollL.map((session) => session.time), ["18:00"]);
  check("isSessionFull erkennt ihn", await isSessionFull(vku, tagL, "18:00"), true);

  const wartendMail = "pruefstand-warteliste@example.invalid";
  const [wartend] = await db
    .insert(waitlistEntries)
    .values({
      lessonTypeId: vku.id,
      startsAt: kursL.startsAt,
      name: `${MARK} Wartend`,
      email: wartendMail,
      phone: "079 000 00 01",
      token: randomBytes(24).toString("base64url"),
    })
    .returning({ id: waitlistEntries.id });
  const benachrichtigt = async () =>
    (await db.select({ at: waitlistEntries.notifiedAt }).from(waitlistEntries).where(eq(waitlistEntries.id, wartend.id)))[0]
      ?.at ?? null;

  // Noch voll: keine Mail.
  await notifyWaitlist(vku.id, kursL.startsAt);
  check("voller Kurs: niemand wird benachrichtigt", await benachrichtigt(), null);

  const [absage] = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(and(eq(bookings.lessonTypeId, vku.id), eq(bookings.startsAt, kursL.startsAt), like(bookings.customerName, `${MARK}%`)))
    .limit(1);
  await db.update(bookings).set({ status: "abgesagt", cancelledBy: "kundschaft", cancelledAt: new Date() }).where(eq(bookings.id, absage.id));
  check("nach einer Absage nicht mehr ausgebucht", (await fullCourseSessions(vku, tagL, 1)).length, 0);

  if (process.env.SMTP_HOST) {
    await notifyWaitlist(vku.id, kursL.startsAt);
    check("freier Platz: Warteliste wird benachrichtigt", (await benachrichtigt()) !== null, true);
  } else {
    note("Wartelisten-Mail übersprungen", "SMTP_HOST nicht gesetzt — ohne Mailversand nicht prüfbar");
  }

  await removeFromWaitlist(vku.id, kursL.startsAt, wartendMail.toUpperCase());
  check("nach der Buchung von der Warteliste gestrichen", await benachrichtigt(), null);
  const [nochDa] = await db.select({ id: waitlistEntries.id }).from(waitlistEntries).where(eq(waitlistEntries.id, wartend.id));
  check("Eintrag ist gelöscht", nochDa === undefined, true);

  // ===================================================================
  console.log("\nSZENARIO M — Kundenhistorie und wer abgesagt hat");
  // ===================================================================
  // Dieselbe Person, einmal mit "079 …", einmal mit "+41 79 …" erfasst.
  const person = { customerEmail: "pruefstand-historie@example.invalid", customerPhone: "079 999 88 77" };
  const confirmed = { confirmedAt: new Date(now - 60 * 24 * HOUR) };
  await insert("M1", -10 * 24 * HOUR, { ...person, ...confirmed });
  await insert("M2", -6 * 24 * HOUR, { ...person, ...confirmed, noShowAt: new Date(now - 6 * 24 * HOUR) });
  const kundeAbgesagt = await insert("M3", -3 * 24 * HOUR, {
    ...person,
    ...confirmed,
    status: "abgesagt",
    cancelledBy: "kundschaft",
    cancelledAt: new Date(now - 3 * 24 * HOUR - 2 * HOUR),
  });
  const schuleAbgesagt = await insert("M4", -2 * 24 * HOUR, {
    ...person,
    ...confirmed,
    status: "abgesagt",
    cancelledBy: "fahrschule",
    cancelledAt: new Date(now - 2 * 24 * HOUR - HOUR),
  });
  const aktuell = await insert("M5", 5 * 24 * HOUR, {
    customerEmail: "",
    customerPhone: "+41 79 999 88 77",
    ...confirmed,
  });
  const historie = (
    await customerHistories([
      { id: aktuell.id, startsAt: aktuell.startsAt, customerEmail: "", customerPhone: "+41 79 999 88 77" },
    ])
  ).get(aktuell.id);
  check("zweiter wahrgenommener Termin (Nichterscheinen zählt nicht)", historie?.position, 2);
  check("einmal nicht erschienen", historie?.noShows, 1);
  check("nur die eigene kurzfristige Absage zählt", historie?.lateCancellations, 1);

  const ausfaelle = async (ref: string, startsAt: Date) => {
    const tag = zurichDay(startsAt);
    const report = await accountingReport(Number(tag.slice(0, 4)), Number(tag.slice(5, 7)));
    return report.chargeable.find((row) => row.reference === ref)?.reason ?? null;
  };
  check("kurzfristige Absage der Kundschaft wird verrechnet", await ausfaelle(kundeAbgesagt.reference, kundeAbgesagt.startsAt), "Absage unter 24 h");
  check("kurzfristige Absage der Fahrschule nicht", await ausfaelle(schuleAbgesagt.reference, schuleAbgesagt.startsAt), null);

  check(
    "Kurs: keine Terminzählung, nur Warnungen",
    describeHistory({ position: 1, noShows: 1, lateCancellations: 0 }, { course: true }),
    { label: null, warnings: ["1× nicht erschienen"] },
  );

  // ===================================================================
  console.log("\nSZENARIO N — Ganzen Kurstermin absagen");
  // ===================================================================
  const tagN = addDays(todayInZurich(), 19);
  await addCourseDate(personA.id, vku.id, tagN, "18:00", "21:00");
  const kursN = (await findSlots({ lessonType: vku, fromDay: tagN, days: 1, staffId: personA.id })).find(
    (slot) => slot.time === "18:00",
  )!;
  for (const who of ["N1", "N2", "N3"]) await book(TESTKURS, personA.id, kursN.startsAt, who);
  await db.insert(waitlistEntries).values({
    lessonTypeId: vku.id,
    startsAt: kursN.startsAt,
    name: `${MARK} Wartend N`,
    email: "pruefstand-n@example.invalid",
    phone: "079 000 00 02",
    token: randomBytes(24).toString("base64url"),
  });
  const ergebnisN = await cancelCourseSession({ lessonTypeId: vku.id, startsAt: kursN.startsAt, message: "Prüfstand" });
  check("alle drei Anmeldungen abgesagt", ergebnisN.cancelled.length, 3);
  check("Warteliste mitgezählt", ergebnisN.waitlist, 1);
  const nachN = await db
    .select({ status: bookings.status, by: bookings.cancelledBy })
    .from(bookings)
    .where(and(eq(bookings.lessonTypeId, vku.id), eq(bookings.startsAt, kursN.startsAt)));
  check(
    "alle abgesagt, von der Fahrschule",
    nachN.every((row) => row.status === "abgesagt" && row.by === "fahrschule"),
    true,
  );
  const wartendN = await db
    .select({ id: waitlistEntries.id })
    .from(waitlistEntries)
    .where(and(eq(waitlistEntries.lessonTypeId, vku.id), eq(waitlistEntries.startsAt, kursN.startsAt)));
  check("Warteliste gelöscht", wartendN.length, 0);
  check(
    "Kurstermin nicht mehr buchbar",
    (await findSlots({ lessonType: vku, fromDay: tagN, days: 1 })).some((slot) => slot.time === "18:00"),
    false,
  );

  // ===================================================================
  console.log("\nSZENARIO P — Termin verschieben, mit Sperre");
  // ===================================================================
  // Person B, Fahrstunde, eigener Tag: 10:00 wird gebucht, dann auf 11:00
  // verlegt; 11:00 darf danach niemand mehr bekommen, 10:00 wieder schon.
  const tagP = addDays(day, 2);
  await addRule(personB.id, fahrstunde.id, zurichWeekday(tagP), "10:00", "14:00");
  const slotsP = await findSlots({ lessonType: fahrstunde, fromDay: tagP, days: 1, staffId: personB.id });
  const zehn = slotsP.find((slot) => slot.time === "10:00")!;
  const elf = slotsP.find((slot) => slot.time === "11:00")!;
  const zwoelf = slotsP.find((slot) => slot.time === "12:00")!;
  check("Testzeiten 10, 11, 12 Uhr frei", [zehn, elf, zwoelf].every(Boolean), true);
  await book("fahrstunde", personB.id, zehn.startsAt, "P1");
  await book("fahrstunde", personB.id, zwoelf.startsAt, "P2");
  const [p1] = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(eq(bookings.customerName, `${MARK} P1`));
  const verschoben = await moveBooking({
    bookingId: p1.id,
    lessonType: fahrstunde,
    staffId: personB.id,
    startsAt: elf.startsAt,
    retentionDays: 30,
    movedBy: "fahrschule",
  });
  check("P1 von 10 auf 11 Uhr verschoben", "ok" in verschoben, true);
  const zeitenP = (await findSlots({ lessonType: fahrstunde, fromDay: tagP, days: 1, staffId: personB.id })).map(
    (slot) => slot.time,
  );
  check("10 Uhr wieder frei, 11 Uhr belegt", [zeitenP.includes("10:00"), zeitenP.includes("11:00")], [true, false]);
  const [p2] = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(eq(bookings.customerName, `${MARK} P2`));
  const kollision = await moveBooking({
    bookingId: p2.id,
    lessonType: fahrstunde,
    staffId: personB.id,
    startsAt: elf.startsAt,
    retentionDays: 30,
    movedBy: "fahrschule",
  });
  check("P2 auf das belegte 11 Uhr wird abgewiesen", "error" in kollision, true);

  // Kurzfristige Absage nach einer Verschiebung durch die Fahrschule: nicht
  // verrechenbar. Nach einer eigenen Verschiebung schon.
  const vonUns = await insert("P3", -2 * 24 * HOUR, {
    status: "abgesagt",
    cancelledBy: "kundschaft",
    cancelledAt: new Date(now - 2 * 24 * HOUR - HOUR),
    movedBy: "fahrschule",
    confirmedAt: new Date(now - 10 * 24 * HOUR),
  });
  const selbst = await insert("P4", -2 * 24 * HOUR + 2 * HOUR, {
    status: "abgesagt",
    cancelledBy: "kundschaft",
    cancelledAt: new Date(now - 2 * 24 * HOUR),
    movedBy: "kundschaft",
    confirmedAt: new Date(now - 10 * 24 * HOUR),
  });
  const tagP3 = zurichDay(vonUns.startsAt);
  const berichtP = await accountingReport(Number(tagP3.slice(0, 4)), Number(tagP3.slice(5, 7)));
  const grundP = (ref: string) => berichtP.chargeable.find((row) => row.reference === ref)?.reason ?? null;
  check("von uns verschoben, dann kurzfristig abgesagt: kostenlos", grundP(vonUns.reference), null);
  check("selbst verschoben, dann kurzfristig abgesagt: verrechnet", grundP(selbst.reference), "Absage unter 24 h");

  // ===================================================================
  console.log("\nSZENARIO Q — Ganzen Kurs verschieben");
  // ===================================================================
  const tagQ = addDays(todayInZurich(), 20);
  const zielQ = addDays(todayInZurich(), 22);
  await addCourseDate(personA.id, vku.id, tagQ, "18:00", "21:00");
  const kursQ = (await findSlots({ lessonType: vku, fromDay: tagQ, days: 1, staffId: personA.id })).find(
    (slot) => slot.time === "18:00",
  )!;
  for (const who of ["Q1", "Q2"]) await book(TESTKURS, personA.id, kursQ.startsAt, who);
  await db.insert(waitlistEntries).values({
    lessonTypeId: vku.id,
    startsAt: kursQ.startsAt,
    name: `${MARK} Wartend Q`,
    email: "pruefstand-q@example.invalid",
    phone: "079 000 00 03",
    token: randomBytes(24).toString("base64url"),
  });
  const umzug = await moveCourseSession({
    lessonTypeId: vku.id,
    startsAt: kursQ.startsAt,
    newDay: zielQ,
    newTime: "19:00",
    message: null,
  });
  check("Kurs verschoben, zwei Anmeldungen", "ok" in umzug ? umzug.moved.length : umzug.error, 2);
  const zielStart = (await findSlots({ lessonType: vku, fromDay: zielQ, days: 1, staffId: personA.id })).find(
    (slot) => slot.time === "19:00",
  );
  check("neuer Kurstermin buchbar, 2 Plätze weniger", zielStart ? vku.capacity - zielStart.seatsLeft : null, 2);
  check(
    "alter Kurstermin weg",
    (await findSlots({ lessonType: vku, fromDay: tagQ, days: 1, staffId: personA.id })).some((slot) => slot.time === "18:00"),
    false,
  );
  const wartendQ = await db
    .select({ startsAt: waitlistEntries.startsAt })
    .from(waitlistEntries)
    .where(eq(waitlistEntries.email, "pruefstand-q@example.invalid"));
  check("Warteliste zieht mit", wartendQ[0]?.startsAt.getTime() === zielStart?.startsAt.getTime(), true);
  // Nachher aufräumen: addCourseDate hat die Zeile angelegt, die jetzt am
  // neuen Tag steht — sie bleibt in createdCourseDates und wird gelöscht.

  // Zweiter Umzug auf eine Zeit, zu der Person A eine Fahrstunde hat.
  await addRule(personA.id, fahrstunde.id, zurichWeekday(zielQ), "08:00", "12:00");
  const fahrQ = (await findSlots({ lessonType: fahrstunde, fromDay: zielQ, days: 1, staffId: personA.id })).find(
    (slot) => slot.time === "09:00",
  )!;
  await book("fahrstunde", personA.id, fahrQ.startsAt, "Q3");
  const konflikt = await moveCourseSession({
    lessonTypeId: vku.id,
    startsAt: zielStart!.startsAt,
    newDay: zielQ,
    newTime: "09:00",
    message: null,
  });
  check("Umzug auf belegte Zeit abgewiesen", "error" in konflikt, true);

  // ===================================================================
  console.log("\nSZENARIO S — Wiederkehrende Verfügbarkeit: täglich, wöchentlich, monatlich");
  // ===================================================================
  const woche = { frequency: "woechentlich" as const, weekday: 2, validFrom: "2026-10-06", validUntil: null };
  check(
    "wöchentlich: nur am Wochentag und erst ab Startdatum",
    [ruleAppliesOn(woche, "2026-09-29", 2), ruleAppliesOn(woche, "2026-10-06", 2), ruleAppliesOn(woche, "2026-10-07", 3)],
    [false, true, false],
  );
  // 31.1.2026 ist der 5. und damit letzte Samstag im Januar.
  const monat = { frequency: "monatlich" as const, weekday: 6, validFrom: "2026-01-31", validUntil: "2026-12-31" };
  check(
    "monatlich ab dem 5. Samstag: jeweils der letzte Samstag, nicht der 31.",
    ["2026-02-28", "2026-03-28", "2026-03-31", "2026-04-25", "2027-01-30"].map((d) =>
      ruleAppliesOn(monat, d, zurichWeekday(d)),
    ),
    [true, true, false, true, false],
  );

  check(
    "Kursserie wöchentlich: jeder Mittwoch bis zum letzten Termin",
    occurrences("woechentlich", "2026-10-07", "2026-11-04"),
    ["2026-10-07", "2026-10-14", "2026-10-21", "2026-10-28", "2026-11-04"],
  );
  check(
    "Kursserie monatlich ab Montag, 28.9.: jeden 4. Montag, egal welches Datum",
    occurrences("monatlich", "2026-09-28", "2027-01-31"),
    ["2026-09-28", "2026-10-26", "2026-11-23", "2026-12-28", "2027-01-25"],
  );
  check(
    "Beschreibung der monatlichen Regel",
    describeRule({ frequency: "monatlich", weekday: 1, validFrom: "2026-09-28", validUntil: null }),
    "Jeden 4. Montag im Monat",
  );
  check("Kursserie täglich über drei Tage", occurrences("taeglich", "2026-10-30", "2026-11-01").length, 3);

  // Eine eigene Person ohne andere Zeiten, damit nur die neue Regel zählt.
  const [personC] = await db
    .insert(staff)
    .values({
      name: `${MARK} Drittperson`,
      email: `${MARK.toLowerCase()}-c@example.invalid`,
      passwordHash: "x",
      calendarToken: `${MARK}-token-c`,
      role: "bearbeiter",
    })
    .returning({ id: staff.id });
  await addOffering(personC.id, fahrstunde.id);
  const tagS = addDays(day, 1);
  const [taeglich] = await db
    .insert(availabilityRules)
    .values({
      staffId: personC.id,
      lessonTypeId: fahrstunde.id,
      frequency: "taeglich",
      weekday: zurichWeekday(tagS),
      startTime: "14:00",
      endTime: "15:00",
      validFrom: tagS,
      validUntil: addDays(tagS, 2),
    })
    .returning({ id: availabilityRules.id });
  createdRules.push(taeglich.id);
  const taeglichSlots = await findSlots({ lessonType: fahrstunde, fromDay: tagS, days: 4, staffId: personC.id });
  check(
    "täglich: drei Tage 14:00, am vierten nichts mehr",
    taeglichSlots.map((s) => `${s.day} ${s.time}`),
    [0, 1, 2].map((offset) => `${addDays(tagS, offset)} 14:00`),
  );

  // ===================================================================
  console.log("\nSZENARIO T — Hinweis, wenn ein Angebot nicht buchbar ist");
  // ===================================================================
  const jetzt = new Date();
  check(
    "noch nie gemeldet: melden",
    shouldAlert(undefined, jetzt),
    true,
  );
  check(
    "dieselbe Lücke vor 2 Tagen gemeldet: nicht nochmals",
    shouldAlert({ alertedAt: new Date(jetzt.getTime() - 2 * 24 * HOUR), lastOkAt: new Date(jetzt.getTime() - 3 * 24 * HOUR) }, jetzt),
    false,
  );
  check(
    "dieselbe Lücke seit 8 Tagen: wöchentliche Erinnerung",
    shouldAlert({ alertedAt: new Date(jetzt.getTime() - 8 * 24 * HOUR), lastOkAt: null }, jetzt),
    true,
  );
  check(
    "neue Lücke 2 h nach der letzten Meldung: erst einen Tag später",
    shouldAlert({ alertedAt: new Date(jetzt.getTime() - 3 * HOUR), lastOkAt: new Date(jetzt.getTime() - 2 * HOUR) }, jetzt),
    false,
  );
  check(
    "neue Lücke 2 Tage nach der letzten Meldung: melden",
    shouldAlert({ alertedAt: new Date(jetzt.getTime() - 2 * 24 * HOUR), lastOkAt: new Date(jetzt.getTime() - HOUR) }, jetzt),
    true,
  );

  // Ein eigenes, inaktives Angebot: erscheint nirgends öffentlich, und
  // fremde Zeiten spielen keine Rolle.
  const [luecke] = await db
    .insert(lessonTypes)
    .values({
      slug: "pruefstand-luecke",
      name: `${MARK} Lücke`,
      durationMinutes: 45,
      bufferMinutes: 0,
      leadTimeHours: 0,
      capacity: 1,
      active: false,
    })
    .returning();
  check("niemand zugeteilt", (await offeringGap(luecke))?.reason, "niemand");
  await addOffering(personC.id, luecke.id);
  check("zugeteilt, aber keine Zeiten", (await offeringGap(luecke))?.reason, "keine-zeiten");
  const tagT = addDays(day, 5);
  await addCourseDate(personC.id, luecke.id, tagT, "09:00", "09:45");
  check("eine freie Zeit: buchbar", await offeringGap(luecke), null);
  const einzige = (await findSlots({ lessonType: luecke, fromDay: tagT, days: 1 }))[0];
  const gebucht = await book("pruefstand-luecke", personC.id, einzige.startsAt, "T1");
  check("die einzige Zeit gebucht", gebucht.ok, true);
  check("danach ausgebucht", (await offeringGap(luecke))?.reason, "ausgebucht");

  // ===================================================================
  console.log("\nSZENARIO U — Kurstermin: fester Beginn, blockiert Fahrstunden");
  // ===================================================================
  await addOffering(personC.id, vku.id);
  const tagU = addDays(day, 8);
  await addCourseDate(personC.id, fahrstunde.id, tagU, "16:00", "20:00");
  await addCourseDate(personC.id, vku.id, tagU, "18:00", "21:00");
  const vkuU = await findSlots({ lessonType: vku, fromDay: tagU, days: 1, staffId: personC.id });
  check("Kurstermin ohne Anmeldung buchbar um 18:00", vkuU.map((s) => s.time), ["18:00"]);
  const fahrU = await findSlots({ lessonType: fahrstunde, fromDay: tagU, days: 1, staffId: personC.id });
  const pauseU = Math.max(fahrstunde.bufferMinutes, vku.bufferMinutes);
  const kursBeginnU = zurichToInstant(tagU, "18:00").getTime() - pauseU * 60_000;
  note("Fahrstunden an dem Tag", fahrU.map((s) => s.time));
  check("Fahrstunde vor dem Kurs möglich", fahrU.some((s) => s.time === "16:00"), true);
  check(
    "keine Fahrstunde in den geplanten Kurstermin hinein (samt Pause)",
    fahrU.every((s) => s.endsAt.getTime() <= kursBeginnU),
    true,
  );

  // Lag vor dem Kurs schon ein Termin im Fenster, rückte der Kursbeginn
  // früher nach hinten. Jetzt fällt der Kurstermin aus, statt zu wandern.
  const tagU2 = addDays(day, 9);
  await addCourseDate(personC.id, vku.id, tagU2, "17:00", "21:00");
  const direkt = await createBooking({
    lessonType: fahrstunde,
    staffId: personC.id,
    startsAt: zurichToInstant(tagU2, "17:00"),
    customerName: `${MARK} U1`,
    customerEmail: "",
    customerPhone: "079 000 00 00",
    priceRappen: 0,
    retentionDays: 30,
  });
  check("Fahrstunde im Kursfenster direkt angelegt", "reference" in direkt, true);
  const vkuU2 = await findSlots({ lessonType: vku, fromDay: tagU2, days: 1, staffId: personC.id });
  check("Kursbeginn wandert nicht auf 18:00", vkuU2.map((s) => s.time), []);

  // ===================================================================
  console.log("\nSZENARIO V — Kursserie: anbieten, absagen, verschieben, löschen");
  // ===================================================================
  const tagV = addDays(day, 20);
  const [serie] = await db
    .insert(availabilityRules)
    .values({
      staffId: personC.id,
      lessonTypeId: vku.id,
      frequency: "woechentlich",
      weekday: zurichWeekday(tagV),
      startTime: "18:00",
      endTime: "21:00",
      validFrom: tagV,
    })
    .returning();
  createdRules.push(serie.id);
  const vkuV = async () =>
    (await findSlots({ lessonType: vku, fromDay: tagV, days: 16, staffId: personC.id })).map(
      (s) => `${s.day} ${s.time}`,
    );
  const wocheV = (n: number) => `${addDays(tagV, n * 7)} 18:00`;
  check("Serie bietet jede Woche einen Kurstermin an", await vkuV(), [wocheV(0), wocheV(1), wocheV(2)]);
  check(
    "früher Abbruch: nur der nächste Kurstermin",
    (await findSlots({ lessonType: vku, fromDay: tagV, days: 366, staffId: personC.id, enough: 1 })).map((s) => s.day),
    [tagV],
  );
  // Am zweiten Serientermin hätte die Person auch Fahrstunden-Zeit.
  await addCourseDate(personC.id, fahrstunde.id, addDays(tagV, 7), "18:00", "21:00");
  const fahrV = async () =>
    (await findSlots({ lessonType: fahrstunde, fromDay: addDays(tagV, 7), days: 1, staffId: personC.id })).length;
  check("Serientermin sperrt die Fahrstunden-Zeit", await fahrV(), 0);

  await cancelCourseSession({ lessonTypeId: vku.id, startsAt: zurichToInstant(addDays(tagV, 7), "18:00"), message: null });
  check("abgesagter Serientermin fällt aus, die Serie läuft weiter", await vkuV(), [wocheV(0), wocheV(2)]);

  const serieVerschoben = await moveCourseSession({
    lessonTypeId: vku.id,
    startsAt: zurichToInstant(addDays(tagV, 14), "18:00"),
    newDay: addDays(tagV, 15),
    newTime: "18:00",
    message: null,
  });
  check("Serientermin lässt sich verschieben", "ok" in serieVerschoben, true);
  check("verschoben: alter Tag weg, neuer da", await vkuV(), [wocheV(0), `${addDays(tagV, 15)} 18:00`]);

  check("nach der Absage ist die Zeit für Fahrstunden wieder frei", (await fahrV()) > 0, true);

  const anmeldungV = await book(TESTKURS, personC.id, zurichToInstant(tagV, "18:00"), "V1");
  check("Anmeldung für den ersten Serientermin", anmeldungV.ok, true);
  await db.transaction(async (tx) => {
    await keepBookedSessions(tx, serie);
    await tx.delete(availabilityRules).where(eq(availabilityRules.id, serie.id));
  });
  check(
    "Serie gelöscht: belegter Termin bleibt als einzelnes Datum, der verschobene auch",
    await vkuV(),
    [wocheV(0), `${addDays(tagV, 15)} 18:00`],
  );

  // ===================================================================
  console.log("\nSZENARIO W — Kurs über zwei Tage (VKU an zwei Abenden)");
  // ===================================================================
  const tagW = addDays(day, 30);
  const [zweiTage] = await db
    .insert(availabilityExceptions)
    .values({
      staffId: personC.id,
      lessonTypeId: vku.id,
      day: tagW,
      startTime: "18:00",
      endTime: "21:30",
      secondDayOffset: 2,
      secondStartTime: "18:00",
      secondEndTime: "21:30",
      available: true,
    })
    .returning({ id: availabilityExceptions.id });
  createdCourseDates.push(zweiTage.id);
  const vkuW = (await findSlots({ lessonType: vku, fromDay: tagW, days: 1, staffId: personC.id }))[0];
  check(
    "Kurstermin mit 2. Kurstag zwei Tage später, Ende wie eingetragen",
    vkuW && [vkuW.time, zurichTime(vkuW.endsAt), vkuW.parts[1]?.day, vkuW.parts[1]?.time, vkuW.parts[1]?.endTime],
    ["18:00", "21:30", addDays(tagW, 2), "18:00", "21:30"],
  );

  await addCourseDate(personC.id, fahrstunde.id, addDays(tagW, 2), "17:00", "22:00");
  const fahrW = await findSlots({ lessonType: fahrstunde, fromDay: addDays(tagW, 2), days: 1, staffId: personC.id });
  // Kurs 18:00–21:30 samt 15 Minuten Pause: frei bleibt nur, was vorher
  // endet oder nachher beginnt.
  check(
    "2. Kurstag sperrt Fahrstunden am Abend",
    fahrW.filter((s) => s.endsAt > zurichToInstant(addDays(tagW, 2), "17:45") && s.startsAt < zurichToInstant(addDays(tagW, 2), "21:45")).length,
    0,
  );

  // Wie die Buchungsseite: Ende und 2. Kurstag kommen aus dem Kurstermin.
  const erstellt = await createBooking({
    lessonType: vku,
    staffId: personC.id,
    startsAt: vkuW.startsAt,
    parts: vkuW.parts,
    customerName: `${MARK} W1`,
    customerEmail: "",
    customerPhone: "079 000 00 00",
    priceRappen: 0,
    retentionDays: 30,
  });
  const anmeldungW = "reference" in erstellt ? { ok: true, message: erstellt.reference } : { ok: false, message: "" };
  check("Anmeldung für den zweitägigen Kurs", anmeldungW.ok, true);
  const [gespeichert] = await db
    .select({ second: bookings.secondStartsAt, secondEnd: bookings.secondEndsAt, endsAt: bookings.endsAt })
    .from(bookings)
    .where(eq(bookings.reference, anmeldungW.message));
  check(
    "Buchung speichert beide Kurstage",
    [zurichTime(gespeichert.endsAt), gespeichert.second && zurichDay(gespeichert.second), gespeichert.secondEnd && zurichTime(gespeichert.secondEnd)],
    ["21:30", addDays(tagW, 2), "21:30"],
  );

  const fahrImZweiten = await createBooking({
    lessonType: fahrstunde,
    staffId: personC.id,
    startsAt: zurichToInstant(addDays(tagW, 2), "19:00"),
    customerName: `${MARK} W2`,
    customerEmail: "",
    customerPhone: "079 000 00 00",
    priceRappen: 0,
    retentionDays: 30,
  });
  check("Fahrstunde am 2. Kurstag wird auch in der letzten Prüfung abgewiesen", "error" in fahrImZweiten, true);

  // Was die Seite "Kurs verschieben" ankündigt und das Verschieben macht:
  // aus dem Kurstermin, und fehlt der, aus den Anmeldungen.
  const formAusTermin = await courseShape(vku.id, vkuW.startsAt, vku.durationMinutes);
  check(
    "Kursform aus dem Kurstermin",
    [formAusTermin.windowMinutes, formAusTermin.days[0]?.offset],
    [210, 2],
  );
  await db.delete(availabilityExceptions).where(eq(availabilityExceptions.id, zweiTage.id));
  const formAusBuchung = await courseShape(vku.id, vkuW.startsAt, vku.durationMinutes);
  check(
    "Kursform ohne Kurstermin: aus der Anmeldung, 2. Kurstag bleibt",
    [formAusBuchung.windowMinutes, formAusBuchung.days[0]?.offset, formAusBuchung.days[0]?.start],
    [210, 2, "18:00"],
  );
  const [zweiTageWieder] = await db
    .insert(availabilityExceptions)
    .values({
      staffId: personC.id,
      lessonTypeId: vku.id,
      day: tagW,
      startTime: "18:00",
      endTime: "21:30",
      secondDayOffset: 2,
      secondStartTime: "18:00",
      secondEndTime: "21:30",
      available: true,
    })
    .returning({ id: availabilityExceptions.id });
  createdCourseDates.push(zweiTageWieder.id);

  // Ist der 2. Kurstag schon belegt, wird der Kurs gar nicht angeboten.
  const tagW2 = addDays(tagW, 7);
  const [zweiTage2] = await db
    .insert(availabilityExceptions)
    .values({
      staffId: personC.id,
      lessonTypeId: vku.id,
      day: tagW2,
      startTime: "18:00",
      endTime: "21:30",
      secondDayOffset: 2,
      secondStartTime: "18:00",
      secondEndTime: "21:30",
      available: true,
    })
    .returning({ id: availabilityExceptions.id });
  createdCourseDates.push(zweiTage2.id);
  await createBooking({
    lessonType: fahrstunde,
    staffId: personC.id,
    startsAt: zurichToInstant(addDays(tagW2, 2), "19:00"),
    customerName: `${MARK} W3`,
    customerEmail: "",
    customerPhone: "079 000 00 00",
    priceRappen: 0,
    retentionDays: 30,
  });
  const vkuW2 = await findSlots({ lessonType: vku, fromDay: tagW2, days: 1, staffId: personC.id });
  check("2. Kurstag belegt: Kurs wird nicht angeboten", vkuW2.length, 0);

  const zweiVerschoben = await moveCourseSession({
    lessonTypeId: vku.id,
    startsAt: vkuW.startsAt,
    newDay: addDays(tagW, 14),
    newTime: "18:00",
    message: null,
  });
  check("zweitägigen Kurs verschieben", "ok" in zweiVerschoben, true);
  const [nachher] = await db
    .select({ startsAt: bookings.startsAt, second: bookings.secondStartsAt })
    .from(bookings)
    .where(eq(bookings.reference, anmeldungW.message));
  check(
    "2. Kurstag wandert im selben Abstand mit",
    [zurichDay(nachher.startsAt), nachher.second && zurichDay(nachher.second)],
    [addDays(tagW, 14), addDays(tagW, 16)],
  );

  // ===================================================================
  console.log("\nSZENARIO Y — VKU ab 2027: vier Blöcke an vier Tagen");
  // ===================================================================
  const vkuNeu = (await lessonTypeBySlug("vku"))!;
  await db.insert(staffLessonTypes).values({ staffId: personC.id, lessonTypeId: vkuNeu.id }).onConflictDoNothing();
  // Der dritte Abend liegt nach der Umstellung auf Sommerzeit (28. März 2027),
  // der Kurs beginnt darum immer vor dem letzten Märzsonntag.
  const naechsterMaerz = (() => {
    const jahr = Number(todayInZurich().slice(0, 4));
    const tag = (j: number) => {
      let montag = `${j}-03-31`;
      while (zurichWeekday(montag) !== 0) montag = addDays(montag, -1);
      return addDays(montag, -13);
    };
    return [jahr, jahr + 1].map(tag).find((d) => d >= "2027-01-01" && d > addDays(todayInZurich(), 5))!;
  })();
  const wocheY = [7, 14, 21].map((offset) => ({ offset, start: "18:00", end: "20:00" }));
  const eintragen = async (tag: string, further: typeof wocheY, ende = "20:00") => {
    const [row] = await db
      .insert(availabilityExceptions)
      .values({ staffId: personC.id, lessonTypeId: vkuNeu.id, day: tag, startTime: "18:00", endTime: ende, ...sessionColumns(further), available: true })
      .returning({ id: availabilityExceptions.id });
    createdCourseDates.push(row.id);
    return row.id;
  };
  await eintragen(naechsterMaerz, wocheY);
  const amTag = async (tag: string) => findSlots({ lessonType: vkuNeu, fromDay: tag, days: 1, staffId: personC.id });
  const [vkuY] = await amTag(naechsterMaerz);
  check(
    "vier Kurstage, alle um 18 Uhr, auch nach der Zeitumstellung",
    vkuY?.parts.map((part) => `${part.day} ${zurichTime(part.startsAt)}`),
    [0, 7, 14, 21].map((offset) => `${addDays(naechsterMaerz, offset)} 18:00`),
  );
  const alteForm = await eintragen(addDays(naechsterMaerz, 1), [{ offset: 2, start: "18:00", end: "21:00" }], "21:00");
  check("alter VKU über zwei Abende wird nicht mehr angeboten", (await amTag(addDays(naechsterMaerz, 1))).length, 0);
  await db.delete(availabilityExceptions).where(eq(availabilityExceptions.id, alteForm));

  const kundeY = { customerName: `${MARK} Y1`, customerEmail: "", customerPhone: "079 000 00 00", priceRappen: 0, retentionDays: 30 };
  const gebuchtY = await createBooking({ lessonType: vkuNeu, staffId: personC.id, startsAt: vkuY.startsAt, parts: vkuY.parts, mustBeOffered: true, ...kundeY });
  const refY = "reference" in gebuchtY ? gebuchtY.reference : "";
  const lesen = async () => (await db.select().from(bookings).where(eq(bookings.reference, refY)))[0];
  check("Buchung kennt alle vier Kurstage", bookingParts(await lesen()).length, 4);

  const vierter = addDays(naechsterMaerz, 21);
  await addCourseDate(personC.id, fahrstunde.id, vierter, "17:00", "22:00");
  check(
    "4. Kurstag sperrt Fahrstunden am Abend",
    (await findSlots({ lessonType: fahrstunde, fromDay: vierter, days: 1, staffId: personC.id })).filter(
      (slot) => slot.endsAt > zurichToInstant(vierter, "17:45") && slot.startsAt < zurichToInstant(vierter, "20:15"),
    ).length,
    0,
  );
  const imVierten = await createBooking({ lessonType: fahrstunde, staffId: personC.id, startsAt: zurichToInstant(vierter, "19:00"), ...kundeY, customerName: `${MARK} Y2` });
  check("Fahrstunde am 4. Kurstag wird auch in der letzten Prüfung abgewiesen", "error" in imVierten, true);
  const konfliktY = await bookingsDuringAbsence({ staffId: personC.id, days: [addDays(naechsterMaerz, 14)], from: "00:00", to: "23:59" });
  check("Abwesenheit am 3. Kurstag nennt den 3. Kurstag", konfliktY.map((entry) => entry.courseDays), [[3]]);

  const umzugY = await moveCourseSession({ lessonTypeId: vkuNeu.id, startsAt: vkuY.startsAt, newDay: addDays(naechsterMaerz, 2), newTime: "17:30", message: null });
  const nachUmzug = bookingParts(await lesen());
  check(
    "ganzen VKU verschieben: alle vier Tage wandern mit",
    ["ok" in umzugY, nachUmzug.map((part) => `${part.day} ${part.time}–${part.endTime}`)],
    [true, [`${addDays(naechsterMaerz, 2)} 17:30–19:30`, ...[9, 16, 23].map((offset) => `${addDays(naechsterMaerz, offset)} 18:00–20:00`)]],
  );

  // Laufender Kurs: 1. und 2. Kurstag vorbei, der 3. in gut 26 Stunden.
  const dritter = new Date(Date.now() + 26 * HOUR);
  const tagDrei = zurichDay(dritter);
  const zeitDrei = `${zurichTime(dritter).slice(0, 2)}:00`;
  const endeDrei = `${zurichTime(dritter).slice(0, 2)}:59`;
  const laufend = partsOf(addDays(tagDrei, -14), zeitDrei, endeDrei, wocheY.map(({ offset }) => ({ offset, start: zeitDrei, end: endeDrei })));
  await db
    .update(bookings)
    .set({ ...bookingColumns(laufend), customerEmail: "pruefstand-kurstag@example.invalid", reviewConsent: true, confirmedAt: new Date(Date.now() - 30 * 24 * HOUR) })
    .where(eq(bookings.reference, refY));
  if (process.env.SMTP_HOST) {
    const laeufe = await Promise.all([sendCourseDayReminders(), sendCourseDayReminders()]);
    check("Erinnerung an den 3. Kurstag: genau eine, auch bei zwei Läufen gleichzeitig", laeufe[0] + laeufe[1], 1);
    check("kein zweiter Versand im nächsten Lauf", await sendCourseDayReminders(), 0);
    const vorherLink = process.env.GOOGLE_REVIEW_URL;
    process.env.GOOGLE_REVIEW_URL = "https://g.page/r/pruefstand/review";
    const mitten = await requestReviews([(await lesen()).id]);
    check("mitten im Kurs wird nicht um eine Bewertung gebeten", [mitten.sent, mitten.notEligible], [0, 1]);
    if (vorherLink === undefined) delete process.env.GOOGLE_REVIEW_URL;
    else process.env.GOOGLE_REVIEW_URL = vorherLink;
  }
  const imFenster = expandByDay(
    await db.select().from(bookings).where(and(eq(bookings.reference, refY), mayFallBetween(zurichToInstant(addDays(tagDrei, 7), "00:00"), zurichToInstant(addDays(tagDrei, 7), "23:59")))),
  ).filter((entry) => entry.part.day === addDays(tagDrei, 7));
  check("4. Kurstag erscheint drei Wochen nach dem ersten in der Übersicht", imFenster.map((entry) => entry.partIndex + 1), [4]);

  // ===================================================================
  console.log("\nSZENARIO R — Bitte um Google-Bewertung");
  // ===================================================================
  if (process.env.SMTP_HOST) {
    const vorherUrl = process.env.GOOGLE_REVIEW_URL;
    process.env.GOOGLE_REVIEW_URL = "https://g.page/r/pruefstand/review";
    const mitJa = { customerEmail: "pruefstand-bewertung@example.invalid", reviewConsent: true, confirmedAt: new Date(now - 10 * 24 * HOUR) };
    const r1 = await insert("R1", -2 * 24 * HOUR, mitJa);
    const r2 = await insert("R2", -1 * 24 * HOUR, mitJa);
    const ohneJa = await insert("R3", -1 * 24 * HOUR, {
      customerEmail: "pruefstand-ohne@example.invalid",
      reviewConsent: false,
      confirmedAt: new Date(now - 10 * 24 * HOUR),
    });
    const nichtDa = await insert("R4", -3 * 24 * HOUR, {
      customerEmail: "pruefstand-nichtda@example.invalid",
      reviewConsent: true,
      noShowAt: new Date(now - 3 * 24 * HOUR),
      confirmedAt: new Date(now - 10 * 24 * HOUR),
    });
    const kuenftig = await insert("R5", 3 * 24 * HOUR, {
      customerEmail: "pruefstand-kuenftig@example.invalid",
      reviewConsent: true,
      confirmedAt: new Date(now - HOUR),
    });
    const erste = await requestReviews([r1.id, ohneJa.id, nichtDa.id, kuenftig.id]);
    check(
      "nur mit Einverständnis, wahrgenommen und vorbei",
      [erste.sent, erste.noConsent, erste.notEligible],
      [1, 1, 2],
    );
    const zweite = await requestReviews([r2.id]);
    check("dieselbe Adresse wird nicht ein zweites Mal gefragt", [zweite.sent, zweite.alreadyAsked], [0, 1]);
    if (vorherUrl === undefined) delete process.env.GOOGLE_REVIEW_URL;
    else process.env.GOOGLE_REVIEW_URL = vorherUrl;
    const ohneLink = await requestReviews([r2.id]);
    check("ohne Bewertungslink geht nichts raus", ohneLink.sent, 0);
  } else {
    note("Bewertungsanfrage übersprungen", "SMTP_HOST nicht gesetzt — ohne Mailversand nicht prüfbar");
  }

  // ===================================================================
  console.log("\nSZENARIO O — Überwachung erkennt Stillstand");
  // ===================================================================
  // Den Zustand der Entwicklungsdatenbank sichern und am Ende zurückschreiben.
  const vorher = await db.select().from(systemChecks);
  try {
    await db.delete(systemChecks);
    const keys = async () => (await currentProblems()).map((problem) => problem.key).sort();

    await markOk("stuendlich");
    await markOk("aufraeumen");
    check("alles frisch: keine Probleme", await keys(), []);

    await markError("mail", new Error("Verbindung abgelehnt"));
    check("Mailfehler wird gemeldet", await keys(), ["mail"]);
    await markOk("mail");
    check("nach erfolgreicher Mail wieder in Ordnung", await keys(), []);

    await db
      .update(systemChecks)
      .set({ lastOkAt: new Date(Date.now() - 4 * HOUR) })
      .where(eq(systemChecks.key, "stuendlich"));
    check("stündlicher Lauf seit 4 h aus: gemeldet", await keys(), ["stuendlich"]);

    await markOk("stuendlich");
    await markError("aufraeumen", new Error("Datenbank weg"));
    check("fehlgeschlagener Aufräumlauf: gemeldet", await keys(), ["aufraeumen"]);
  } finally {
    await db.delete(systemChecks);
    if (vorher.length > 0) await db.insert(systemChecks).values(vorher);
  }

  // ===================================================================
  console.log("\nSZENARIO X — Adresse für das Seitenlimit");
  // ===================================================================
  check("eigener Proxy-Eintrag zählt, vorgeschobener nicht", ipFromHeaders("6.6.6.6, 203.0.113.9", null, 1), "203.0.113.9");
  check("zu hoch eingestellte Proxyzahl: X-Real-IP zählt nicht", ipFromHeaders("203.0.113.9", "6.6.6.6", 2), "203.0.113.9");
  check("X-Real-IP nur ohne X-Forwarded-For", ipFromHeaders(null, "::ffff:203.0.113.9", 1), "203.0.113.9");
  check("IPv4 bleibt einzeln", networkKey("203.0.113.9"), "203.0.113.9");
  check(
    "IPv6 zählt pro /64-Netz",
    [networkKey("2001:db8:1:2:aaaa::1"), networkKey("2001:0db8:0001:0002:ffff:1:2:3"), networkKey("2001:db8::1")],
    ["2001:db8:1:2::/64", "2001:db8:1:2::/64", "2001:db8:0:0::/64"],
  );

  console.log(`\n${failures === 0 ? "Alle Prüfungen bestanden." : `${failures} Prüfung(en) fehlgeschlagen.`}`);

  await cleanup();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error(error);
  await cleanup();
  process.exit(1);
});
