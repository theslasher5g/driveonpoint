/**
 * Prüflauf für die Ausbildungskarten über die echten Server Actions:
 * Zuordnung, Zugriff, Einträge, Aufbewahrung. Dazu das Wochenblatt und der
 * Hinweis auf die FABER-PIN.
 *
 * Aufruf: npm run pruefen:karten
 *
 * ACHTUNG: schreibt in die Datenbank unter DATABASE_URL, führt dort auch den
 * Löschlauf aus und räumt am Ende auf. Nur gegen eine Entwicklungsdatenbank.
 */
import { eq, inArray, like, sql } from "drizzle-orm";
import { db, pool } from "@/lib/db";
import { auditLog, availabilityExceptions, bookings, staff, studentEntries, students } from "@/lib/db/schema";
import { createBooking, lessonTypeBySlug, moveBooking, newCancelToken, newReference } from "@/lib/booking";
import { bookingColumns, partsOf } from "@/lib/course-parts";
import { purgeExpiredCustomerData, runRetention } from "@/lib/retention";
import { bookingForCard, createDueCards, customersWithoutCard, listStudents, readCard, totals } from "@/lib/students";
import { TRAINING_ITEMS } from "@/lib/training-plan";
import { addDays, todayInZurich, zurichDay, zurichTime, zurichToInstant, zurichWeekday } from "@/lib/time";
import { sendBookingConfirmation, sendBookingReminder } from "@/lib/booking-mail";
import { FABER_PIN_HINT } from "@/lib/nothilfe";
import { readTeachingDays } from "@/lib/week-sheet";
import * as karten from "@/app/team/ausbildung/actions";
import { testkursAnlegen, testkursLoeschen } from "../testkurs";
import { RedirectSignal } from "./stubs/next-navigation";

const MARK = "KARTENPRUEF";
let failures = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (!ok) failures += 1;
  console.log(`${ok ? "  OK  " : " FEHL "} ${label}${!ok && detail !== undefined ? `\n         ${JSON.stringify(detail)}` : ""}`);
}

type User = { id: string; name: string; role: "admin" | "manager" | "bearbeiter"; mustChangePassword: boolean };
const g = globalThis as unknown as { __simUser?: User };
const as = (user: User) => (g.__simUser = user);

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}
async function run<T>(action: () => Promise<T>): Promise<{ redirect?: string; result?: T; thrown?: string }> {
  try {
    return { result: await action() };
  } catch (error) {
    if (error instanceof RedirectSignal) return { redirect: error.url };
    return { thrown: error instanceof Error ? error.message : String(error) };
  }
}

async function cleanup() {
  const ids = (await db.select({ id: staff.id }).from(staff).where(like(staff.name, `${MARK}%`))).map((row) => row.id);
  if (ids.length > 0) {
    await db.delete(students).where(
      sql`${students.staffId} in ${ids} or exists (select 1 from bookings b where b.student_id = ${students.id} and b.staff_id in ${ids})`,
    );
    await db.delete(bookings).where(inArray(bookings.staffId, ids));
    await db.delete(auditLog).where(inArray(auditLog.actorId, ids));
    await db.delete(staff).where(inArray(staff.id, ids));
  }
  await testkursLoeschen();
}

async function main() {
  if (process.env.NODE_ENV === "production") throw new Error("Läuft nicht mit NODE_ENV=production.");
  await cleanup();
  const fahrstunde = (await lessonTypeBySlug("fahrstunde"))!;
  const nothilfe = (await lessonTypeBySlug("nothilfekurs"))!;
  const kurs = await testkursAnlegen();
  const person = async (key: string, role: User["role"]): Promise<User> => {
    const [row] = await db
      .insert(staff)
      .values({ name: `${MARK} ${key}`, email: `karte-${key}@example.invalid`, passwordHash: "x", calendarToken: `${MARK}-${key}`, role, mustChangePassword: false })
      .returning();
    return { id: row.id, name: row.name, role, mustChangePassword: false };
  };
  const anna = await person("anna", "bearbeiter");
  const beat = await person("beat", "bearbeiter");
  const chef = await person("chef", "manager");
  const dora = await person("dora", "bearbeiter");

  const today = todayInZurich();
  type Extra = Partial<typeof bookings.$inferInsert>;
  const book = async (who: User, name: string, day: string, time: string, extra: Extra = {}) => {
    const startsAt = zurichToInstant(day, time);
    const [row] = await db
      .insert(bookings)
      .values({
        reference: newReference(),
        cancelToken: newCancelToken(),
        lessonTypeId: fahrstunde.id,
        staffId: who.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 45 * 60_000),
        status: "bestaetigt",
        customerName: name,
        customerPhone: "+41 79 111 22 33",
        purgeAfter: zurichToInstant(addDays(day, 30), "12:00"),
        ...extra,
      })
      .returning();
    return row;
  };
  const again = async (id: string) => (await db.select().from(bookings).where(eq(bookings.id, id)))[0];
  const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

  // --- Wer braucht eine Karte? ------------------------------------------------
  const first = await book(anna, "Lena Meier", addDays(today, -10), "09:00", { customerEmail: "lena@example.invalid" });
  await book(anna, " lena  MEIER ", addDays(today, -3), "09:00", { customerPhone: "079 111 22 33" });
  const viaMail = await book(anna, "Lena Meier", addDays(today, -2), "09:00", { customerPhone: "+41 76 000 00 00", customerEmail: "LENA@example.invalid" });
  const planned = await book(anna, "Lena Meier", addDays(today, 4), "09:00");
  const missed = await book(anna, "Lena Meier", addDays(today, -4), "09:00", { noShowAt: new Date() });
  const cancelled = await book(anna, "Lena Meier", addDays(today, -5), "09:00", { status: "abgesagt" });
  const brother = await book(anna, "Tim Meier", addDays(today, -6), "09:00");
  const namesake = await book(beat, "Lena Meier", addDays(today, -6), "11:00", { customerPhone: "+41 78 999 88 77" });
  const aid = await book(beat, "Nora Hilf", addDays(today, -6), "14:00", { lessonTypeId: nothilfe.id });
  await book(beat, "Nur Geplant", addDays(today, 6), "14:00");
  const vkuDay = addDays(today, -8);
  const vkuParts = partsOf(vkuDay, "18:00", "20:00", [{ offset: 1, start: "18:00", end: "20:00" }]);
  const vku = await book(beat, "Lena Meier", vkuDay, "18:00", { lessonTypeId: kurs.id, ...bookingColumns(vkuParts) });

  let missing = await customersWithoutCard(chef);
  const own = missing.filter((entry) => [anna.id, beat.id].includes(entry.staffId ?? ""));
  check("Ohne Karte: drei Personen, nicht Nothilfe, nicht nur Geplantes", same(own.map((entry) => entry.name.trim()), ["Lena Meier", "Lena Meier", "Tim Meier"]), own);
  check("Ohne Karte: frühestes Löschdatum zählt", own[0]?.purgeDay === addDays(today, 20), own[0]);
  missing = await customersWithoutCard(beat);
  check("Ohne Karte: Fahrlehrperson sieht nur eigene", missing.length === 1 && missing[0].bookingId === namesake.id, missing);

  // --- Anlegen und zuordnen -----------------------------------------------------
  as(anna);
  const created = await run(() => karten.createStudentAction({}, form({ termin: first.id, name: "Lena Meier", telefon: "+41 79 111 22 33", email: "lena@example.invalid" })));
  const lenaId = created.redirect?.split("/").pop() ?? "";
  check("Anlegen: führt zur Karte", /^\/team\/ausbildung\/[0-9a-f-]{36}$/.test(created.redirect ?? ""), created);
  let card = (await readCard(anna, lenaId))!;
  check("Karte: Schreibweise, Nummer und Mail finden dieselbe Person", totals(card.lessons, "praxis").count === 3, card?.lessons);
  check("Karte: Mail-Termin mit anderer Nummer gehört dazu", (await again(viaMail.id)).studentId === lenaId);
  check("Karte: VKU zählt mit beiden Kurstagen als Theorie", totals(card.lessons, "theorie").minutes === 240, totals(card.lessons, "theorie"));
  check("Karte: geplante Stunde steht da, zählt aber nicht", card.lessons.some((lesson) => !lesson.given) && totals(card.lessons, "praxis").minutes === 135);
  check("Karte: nicht erschienen und abgesagt stehen nicht drauf", ![missed.id, cancelled.id].some((id) => card.lessons.some((lesson) => lesson.key.startsWith(id))));
  check("Karte: Bruder mit derselben Nummer kommt nicht drauf", (await again(brother.id)).studentId === null);
  check("Karte: Namensvetterin mit anderer Nummer kommt nicht drauf", (await again(namesake.id)).studentId === null);
  check("Karte: Nothilfekurs führt zu keiner Karte", (await bookingForCard(beat, aid.id)) === null);

  const twice = await Promise.all([1, 2, 3].map(() => run(() => karten.createStudentAction({}, form({ name: "tim  meier", telefon: "+41 79 111 22 33" })))));
  check("Anlegen: dreifacher Klick ergibt eine Karte", new Set(twice.map((entry) => entry.redirect)).size === 1 && !!twice[0].redirect, twice);
  check("Anlegen: Name fehlt", !!(await karten.createStudentAction({}, form({ name: " ", telefon: "+41 79 111 22 33" }))).error);
  check("Anlegen: ohne Nummer und Mail nicht möglich", !!(await karten.createStudentAction({}, form({ name: "Ohne Kontakt" }))).error);
  const badPhone = await karten.createStudentAction({}, form({ name: "Falsche Nummer", telefon: "12" }));
  check("Anlegen: falsche Nummer, Eingaben bleiben stehen", !!badPhone.error && badPhone.values?.name === "Falsche Nummer", badPhone);
  const foreign = await karten.createStudentAction({}, form({ name: "Eigene Karte", telefon: "+41 79 555 55 55", person: beat.id })).catch((error) => error);
  const foreignId = foreign instanceof RedirectSignal ? foreign.url.split("/").pop()! : "";
  check("Anlegen: Fahrlehrperson kann niemand anderem eine Karte zuteilen", (await readCard(anna, foreignId))?.staffId === anna.id);

  // --- Zugriff ---------------------------------------------------------------------
  const timId = twice[0].redirect!.split("/").pop()!;
  as(beat);
  check("Zugriff: fremde Karte bleibt zu", (await readCard(beat, timId)) === null);
  check("Zugriff: Stand einer fremden Karte lässt sich nicht ändern", !!(await karten.setLevelAction(timId, "lenken", 3)).error);
  check("Zugriff: Notiz auf fremder Karte abgelehnt", !!(await karten.saveNoteAction({}, form({ karte: timId, notiz: "x" }))).error);
  check("Zugriff: Eintrag auf fremder Karte abgelehnt", !!(await karten.addEntryAction({}, form({ karte: timId, art: "praxis", tag: today, von: "00:00", bis: "00:01" }))).error);
  check("Zugriff: Angaben einer fremden Karte bleiben", !!(await karten.updateStudentAction({}, form({ karte: timId, name: "Weg", telefon: "+41 79 111 22 33" }))).error);
  check("Zugriff: Löschen nur für die Leitung", !!(await run(() => karten.deleteStudentAction(form({ karte: timId })))).thrown);
  const alien = await run(() => karten.linkBookingAction(form({ termin: brother.id, karte: lenaId })));
  check("Zugriff: fremder Termin lässt sich nicht zuordnen", alien.redirect === "/team/ausbildung" && (await again(brother.id)).studentId === timId, alien);
  check("Zugriff: keine gültige Kennung stört nicht", (await readCard(beat, "' or 1=1 --")) === null);
  check("Zugriff: Beat sieht Lena, weil er ihren Kurs gab", (await readCard(beat, lenaId))?.name === "Lena Meier" && (await again(vku.id)).studentId === lenaId);
  await book(beat, "Tim Meier", addDays(today, 2), "09:00");
  check("Zugriff: mit eigener Stunde sieht auch die Vertretung die Karte", (await readCard(beat, timId))?.name === "tim meier" || (await readCard(beat, timId))?.name === "tim  meier");
  await karten.updateStudentAction({}, form({ karte: timId, name: "Tim Meier", telefon: "+41 79 111 22 33", person: beat.id }));
  check("Zugriff: Vertretung korrigiert den Namen, übernimmt die Karte aber nicht", (await readCard(anna, timId))?.staffId === anna.id && (await readCard(anna, timId))?.name === "Tim Meier");
  check("Liste: jede Person nur ihre Karten", same((await listStudents(beat)).map((row) => row.id), [lenaId, timId]), await listStudents(beat));

  // --- Von Hand zuordnen und lösen ----------------------------------------------------
  as(anna);
  const nick = await book(anna, "Leni", addDays(today, -1), "09:00");
  const nickAgain = await book(anna, "Leni", addDays(today, 5), "09:00");
  await run(() => karten.linkBookingAction(form({ termin: nick.id, karte: lenaId })));
  card = (await readCard(anna, lenaId))!;
  check("Zuordnen: weitere Termine unter dem Spitznamen folgen von selbst", (await again(nickAgain.id)).studentId === lenaId);
  check("Zuordnen: nur von Hand Zugeordnetes lässt sich lösen", card.lessons.filter((lesson) => lesson.unlinkId).length === 2, card.lessons);
  await karten.unlinkBookingAction(form({ karte: lenaId, termin: nick.id }));
  await readCard(anna, lenaId);
  check("Lösen: beide Termine weg und nicht wieder da", (await again(nick.id)).studentId === null && (await again(nickAgain.id)).studentId === null);

  // --- Stand, Notiz, Einträge -----------------------------------------------------------
  await Promise.all(TRAINING_ITEMS.slice(0, 8).map((item) => karten.setLevelAction(lenaId, item.key, 3)));
  await karten.setLevelAction(lenaId, TRAINING_ITEMS[0].key, 0);
  card = (await readCard(anna, lenaId))!;
  check("Stand: acht gleichzeitige Tipper, keiner geht verloren", Object.keys(card.progress).length === 7 && !card.progress[TRAINING_ITEMS[0].key], card.progress);
  check("Stand: mit Datum", card.progress[TRAINING_ITEMS[1].key]?.day === today);
  for (const [key, level] of [["erfunden", 1], ["lenken", 4], ["lenken", -1], ["lenken", 1.5]] as const) {
    check(`Stand: ${key}/${level} abgelehnt`, !!(await karten.setLevelAction(lenaId, key, level)).error);
  }
  await karten.saveNoteAction({}, form({ karte: lenaId, notiz: "  Kreisel üben <b>  " }));
  check("Notiz: gespeichert", (await readCard(anna, lenaId))?.note === "Kreisel üben <b>");
  const entry = (values: Record<string, string>) => karten.addEntryAction({}, form({ karte: lenaId, ...values }));
  const old = addDays(today, -100);
  check("Nachtrag: Fahrstunde", !!(await entry({ art: "praxis", tag: old, von: "10:00", bis: "11:30" })).ok);
  check("Nachtrag: dieselbe Zeit nicht doppelt", !!(await entry({ art: "praxis", tag: old, von: "11:00", bis: "12:00" })).error);
  check("Nachtrag: überschneidet eine gebuchte Stunde", !!(await entry({ art: "praxis", tag: addDays(today, -10), von: "09:30", bis: "10:15" })).error);
  check("Nachtrag: direkt danach geht", !!(await entry({ art: "theorie", tag: old, von: "11:30", bis: "12:00" })).ok);
  const wrong: Record<string, Record<string, string>> = {
    Zukunft: { art: "praxis", tag: addDays(today, 1), von: "10:00", bis: "11:00" },
    "Ende vor Beginn": { art: "praxis", tag: old, von: "15:00", bis: "14:00" },
    "31. Februar": { art: "praxis", tag: "2026-02-31", von: "10:00", bis: "11:00" },
    "unbekannte Art": { art: "geschenkt", tag: old, von: "13:00", bis: "14:00" },
    "ohne Zeiten": { art: "praxis", tag: old },
    "Prüfung ohne Resultat": { art: "pruefung-praxis", tag: old },
  };
  for (const [label, values] of Object.entries(wrong)) {
    const state = await entry(values);
    check(`Nachtrag: ${label} abgelehnt, Eingaben bleiben`, !!state.error && state.values?.tag === values.tag, state);
  }
  await entry({ art: "pruefung-praxis", tag: addDays(today, -50), resultat: "nicht-bestanden" });
  check("Prüfung: nicht bestanden heisst nicht fertig", (await listStudents(anna)).find((row) => row.id === lenaId)?.done === false);
  await entry({ art: "pruefung-praxis", tag: addDays(today, -1), resultat: "bestanden" });
  const row = (await listStudents(anna)).find((candidate) => candidate.id === lenaId)!;
  check("Liste: fertig, vier Fahrstunden, nächste geplant", row.done && row.lessons === 4 && row.nextAt?.getTime() === planned.startsAt.getTime() && row.lastDay === addDays(today, -2), row);
  card = (await readCard(anna, lenaId))!;
  const extra = card.lessons.find((lesson) => lesson.entryId)!;
  await karten.deleteEntryAction(form({ karte: timId, eintrag: extra.entryId! }));
  check("Löschen: Eintrag nur über die eigene Karte", (await readCard(anna, lenaId))!.lessons.some((lesson) => lesson.entryId === extra.entryId));
  await karten.deleteEntryAction(form({ karte: lenaId, eintrag: extra.entryId! }));
  check("Löschen: Eintrag weg", !(await readCard(anna, lenaId))!.lessons.some((lesson) => lesson.entryId === extra.entryId));

  // --- Wochenblatt ----------------------------------------------------------------------
  // Eine Woche, die sicher ganz vorbei ist: Montag vor zwei bis drei Wochen.
  const monday = addDays(today, -14 - ((zurichWeekday(today) + 6) % 7));
  const on = (offset: number) => addDays(monday, offset);
  await book(dora, "Woche Eins", on(0), "09:00");
  await book(dora, "Woche Zwei", on(0), "09:45");
  await book(dora, "Woche Drei", on(0), "14:00");
  await book(dora, "Nicht Da", on(1), "09:00", { noShowAt: new Date() });
  await book(dora, "Abgesagt", on(1), "10:00", { status: "abgesagt" });
  await book(dora, "Nothilfe", on(1), "13:00", { lessonTypeId: nothilfe.id });
  // Kurs mit drei Angemeldeten, beginnt in der Vorwoche und endet in dieser.
  const across = partsOf(on(-2), "18:00", "20:00", [{ offset: 4, start: "18:30", end: "20:30" }]);
  for (const name of ["Kurs A", "Kurs B", "Kurs C"]) {
    await book(dora, name, on(-2), "18:00", { lessonTypeId: kurs.id, ...bookingColumns(across) });
  }
  // Ohne Namen (nach dem Löschlauf) zählt eine Lektion weiter.
  await book(dora, "egal", on(6), "23:00", { customerName: null, customerPhone: null, anonymisedAt: new Date() });
  await book(dora, "Künftig", addDays(today, 3), "09:00");
  const week = await readTeachingDays(dora.id, on(0), on(6));
  check("Wochenblatt: sieben Tage ab Montag", week.length === 7 && week[0].day === on(0) && zurichWeekday(week[0].day) === 1);
  check("Wochenblatt: Montag 135 Minuten Praxis, Anschluss zusammengefasst", week[0].practice === 135 && JSON.stringify(week[0].times.map((time) => `${time.from}-${time.to}`)) === '["09:00-10:30","14:00-14:45"]', week[0]);
  check("Wochenblatt: ohne Nichterschienene, Abgesagtes und Nothilfe", week[1].practice === 0 && week[1].theory === 0, week[1]);
  check("Wochenblatt: Kurs aus der Vorwoche zählt am 2. Kurstag, und nur einmal", week[2].theory === 120 && week.reduce((sum, day) => sum + day.theory, 0) === 120, week);
  check("Wochenblatt: Lektion ohne Namen zählt, Sonntagabend gehört noch dazu", week[6].practice === 45, week[6]);
  check("Wochenblatt: Künftiges zählt nicht", (await readTeachingDays(dora.id, today, addDays(today, 6))).every((day) => day.practice === 0));
  as(chef);
  const forDora = { art: "theorie", tag: on(3), von: "17:00", bis: "18:00", lehrperson: dora.id };
  check("Nachtrag: Leitung trägt für jemand anderen ein", !!(await entry(forDora)).ok);
  check("Wochenblatt: Nachtrag zählt bei dieser Person", (await readTeachingDays(dora.id, on(3), on(3)))[0].theory === 60 && (await readTeachingDays(chef.id, on(3), on(3)))[0].theory === 0);
  check("Nachtrag: unbekannte Lehrperson abgelehnt", !!(await entry({ ...forDora, von: "19:00", bis: "20:00", lehrperson: "00000000-0000-4000-8000-000000000000" })).error);
  as(anna);
  await entry({ ...forDora, von: "19:00", bis: "20:00" });
  check("Nachtrag: Fahrlehrperson trägt nur für sich ein", (await readTeachingDays(dora.id, on(3), on(3)))[0].theory === 60 && (await readTeachingDays(anna.id, on(3), on(3)))[0].theory === 60);

  // --- FABER-PIN in den Mails ----------------------------------------------------------------
  const sent: { text: string; html: string }[] = [];
  (globalThis as unknown as { __dopMail: unknown }).__dopMail = {
    sendMail: async (mail: { text: string; html: string }) => void sent.push(mail),
  };
  const soon = new Date(Date.now() + 29 * 3_600_000);
  for (const slug of ["nothilfekurs", "vku", undefined]) {
    const common = { to: "x@example.invalid", name: "Test", reference: "AAA-111", cancelToken: "t", lessonName: "Kurs", durationMinutes: 300, capacity: 12, slug };
    await sendBookingConfirmation({ ...common, day: zurichDay(soon), time: zurichTime(soon), priceRappen: 12000 });
    await sendBookingReminder({ ...common, startsAt: soon });
  }
  const hinted = sent.map((mail) => [mail.text.includes(FABER_PIN_HINT), mail.html.includes(FABER_PIN_HINT)]);
  check("FABER-PIN: in Bestätigung und Erinnerung, nur beim Nothilfekurs", JSON.stringify(hinted) === JSON.stringify([[true, true], [true, true], ...Array(4).fill([false, false])]), hinted);
  check("FABER-PIN: Mail ohne leere Lücken", sent.every((mail) => !mail.text.includes("\n\n\n") && !/undefined|null/.test(mail.text + mail.html)));

  // --- Frist der Kundendaten: zwei Jahre, frühere Buchungen 30 Tage ------------------------------
  const daysKept = (row: { startsAt: Date; purgeAfter: Date }) =>
    Math.round((row.purgeAfter.getTime() - row.startsAt.getTime()) / 86_400_000);
  const made = await createBooking({
    lessonType: fahrstunde,
    staffId: dora.id,
    startsAt: zurichToInstant(addDays(today, 10), "09:00"),
    customerName: "Neu Gebucht",
    customerEmail: "",
    customerPhone: "+41 79 000 11 22",
    priceRappen: 9000,
  });
  const fresh = "reference" in made ? (await db.select().from(bookings).where(eq(bookings.reference, made.reference)))[0] : null;
  check("Frist: neue Buchung bleibt zwei Jahre", !!fresh && daysKept(fresh) === 731, made);
  const former = await book(dora, "Früher Gebucht", addDays(today, 11), "09:00");
  for (const [row, time, kept] of [[fresh!, "13:00", 731], [former, "15:00", 30]] as const) {
    const result = await moveBooking({
      bookingId: row.id,
      lessonType: fahrstunde,
      staffId: dora.id,
      startsAt: zurichToInstant(addDays(today, 20), time),
      movedBy: "fahrschule",
    });
    const after = await again(row.id);
    check(`Frist: verschoben bleibt es bei ${kept} Tagen`, "ok" in result && daysKept(after) === kept && zurichDay(after.startsAt) === addDays(today, 20), { result, after: after.purgeAfter });
  }
  for (const back of [40, 20]) {
    await db.insert(availabilityExceptions).values({ staffId: dora.id, day: addDays(today, -back), startTime: "08:00", endTime: "09:00", available: false, note: `${MARK} Arzt` });
  }

  // --- Aufbewahrung ---------------------------------------------------------------------
  // Nie geöffnete, neue Stunde: muss im selben Lauf zuerst auf die Karte.
  const late = await book(anna, "Lena Meier", addDays(today, -31), "15:00");
  const before = totals((await readCard(anna, lenaId))!.lessons, "praxis").count;
  await db.update(bookings).set({ studentId: null, purgeAfter: new Date(Date.now() - 1000) }).where(eq(bookings.id, late.id));
  await db.update(bookings).set({ purgeAfter: new Date(Date.now() - 1000) }).where(eq(bookings.id, first.id));
  await purgeExpiredCustomerData();
  const purged = await again(late.id);
  check("Löschlauf: Name weg, Lektion bleibt auf der Karte", purged.customerName === null && purged.customerPhone === null && purged.studentId === lenaId, purged);
  card = (await readCard(anna, lenaId))!;
  check("Löschlauf: Anzahl Lektionen unverändert", totals(card.lessons, "praxis").count === before && card.name === "Lena Meier", card.lessons.length);

  const back = (months: number) => sql`now() - make_interval(months => ${months})`;
  const [expired] = await db.insert(students).values({ name: `${MARK} alt`, staffId: anna.id, createdAt: back(25) }).returning();
  const [recent] = await db.insert(students).values({ name: `${MARK} mit Prüfung`, staffId: anna.id, createdAt: back(40) }).returning();
  await db.insert(studentEntries).values({ studentId: recent.id, kind: "pruefung-praxis", day: addDays(today, -700), passed: true });
  const [lesson] = await db.insert(students).values({ name: `${MARK} mit Stunde`, staffId: anna.id, createdAt: back(40) }).returning();
  const oldBooking = await book(anna, "egal", addDays(today, -700), "09:00", { studentId: lesson.id, customerName: null, customerPhone: null, anonymisedAt: new Date() });
  const [over] = await db.insert(students).values({ name: `${MARK} abgelaufen`, staffId: anna.id, createdAt: back(40) }).returning();
  const overBooking = await book(anna, "egal", addDays(today, -760), "09:00", { studentId: over.id, customerName: null, customerPhone: null, anonymisedAt: new Date() });
  await runRetention();
  const notes = await db.select({ day: availabilityExceptions.day, note: availabilityExceptions.note }).from(availabilityExceptions).where(eq(availabilityExceptions.staffId, dora.id));
  check("Frist: Abwesenheitsnotizen weiterhin nach 30 Tagen weg", notes.length === 2 && notes.every((entry) => (entry.note === null) === (entry.day === addDays(today, -40))), notes);
  const left = (await db.select({ id: students.id }).from(students).where(like(students.name, `${MARK}%`))).map((entry) => entry.id);
  check("Frist: nach zwei Jahren gelöscht, vorher nicht", same(left, [recent.id, lesson.id]), { left, expired: expired.id });
  check("Frist: Termin bleibt namenlos bestehen", (await again(overBooking.id)).studentId === null && (await again(oldBooking.id)).studentId === lesson.id);

  // --- Protokoll und Löschen von Hand ------------------------------------------------------
  const log = JSON.stringify(await db.select({ detail: auditLog.detail }).from(auditLog).where(inArray(auditLog.actorId, [anna.id, beat.id])));
  check("Protokoll: ohne Namen und Nummern der Kundschaft", !/Lena|Meier|111 22 33|Kreisel/i.test(log), log.slice(0, 300));
  as(chef);
  await run(() => karten.deleteStudentAction(form({ karte: lenaId })));
  check("Löschen: Karte weg, Termine bleiben", (await readCard(chef, lenaId)) === null && (await again(planned.id)).status === "bestaetigt" && (await again(planned.id)).studentId === null);

  // --- Von selbst anlegen --------------------------------------------------------------------
  const emil = await person("emil", "bearbeiter");
  const status = async () =>
    Object.fromEntries((await customersWithoutCard(emil)).map((entry) => [entry.name, entry.next]));
  const cardOf = async (id: string) => (await again(id)).studentId;
  const yesterday = addDays(today, -1);
  const solo = await book(emil, "Auto Solo", addDays(today, -3), "09:00", { customerPhone: "+41 79 300 00 01" });
  const solo2 = await book(emil, "auto  solo", yesterday, "09:00", { customerPhone: "079 300 00 01" });
  const kid1 = await book(emil, "Auto Kind Eins", addDays(today, -5), "09:00", { customerPhone: "+41 79 300 00 02" });
  const kid2 = await book(emil, "Auto Kind Zwei", addDays(today, -4), "09:00", { customerPhone: "+41 79 300 00 02" });
  const silent = await book(emil, "Auto Ohne Kontakt", yesterday, "11:00", { customerPhone: "12" });
  const absent = await book(emil, "Auto Nicht Da", yesterday, "12:00", { customerPhone: "+41 79 300 00 03", noShowAt: new Date() });
  const future = await book(emil, "Auto Morgen", addDays(today, 1), "12:00", { customerPhone: "+41 79 300 00 04" });
  const todays = await book(emil, "Auto Heute", today, "00:00", { customerPhone: "+41 79 300 00 05" });
  const lapsed = await book(emil, "Auto Abgelaufen", addDays(today, -732), "09:00", { customerPhone: "+41 79 300 00 06", purgeAfter: zurichToInstant(addDays(today, 1), "12:00") });
  const helper = await book(emil, "Auto Nothilfe", yesterday, "14:00", { customerPhone: "+41 79 300 00 07", lessonTypeId: nothilfe.id });
  const leaving = await book(emil, "Auto Letzter Tag", addDays(today, -31), "14:00", { customerPhone: "+41 79 300 00 08", purgeAfter: new Date(Date.now() - 1000) });
  const planNow = await status();
  check("Automatik: Liste sagt, wie es weitergeht", JSON.stringify(Object.entries(planNow).sort()) === JSON.stringify(Object.entries({ "Auto Solo": "nachts", "Auto Kind Eins": "nachts", "Auto Kind Zwei": "aehnlich", "Auto Ohne Kontakt": "kontakt", "Auto Heute": "nachts", "Auto Letzter Tag": "nachts" }).sort()), planNow);

  await runRetention();
  const soloCard = await cardOf(solo.id);
  check("Automatik: eine Karte für beide Stunden, zuständig ist die Fahrlehrperson", !!soloCard && (await cardOf(solo2.id)) === soloCard && (await readCard(emil, soloCard))?.staffId === emil.id);
  check("Automatik: Geschwister nicht auf dieselbe Karte, das zweite wartet auf das Team", !!(await cardOf(kid1.id)) && (await cardOf(kid2.id)) === null);
  const without = await Promise.all([silent, absent, future, todays, lapsed, helper].map((row) => cardOf(row.id)));
  check("Automatik: keine Karte ohne Kontakt, bei Abwesenheit, Geplantem, Heutigem, Abgelaufenem, Nothilfe", without.every((id) => id === null), without);
  const saved = await again(leaving.id);
  check("Automatik: Karte entsteht noch vor dem Löschen der Angaben", saved.customerName === null && (await readCard(emil, saved.studentId ?? ""))?.name === "Auto Letzter Tag", saved);
  const systemLog = await db.select({ detail: auditLog.detail }).from(auditLog).where(sql`${auditLog.action} = 'ausbildungskarte.angelegt' and ${auditLog.actorLabel} = 'System'`);
  check("Automatik: im Protokoll als System, ohne Namen", systemLog.length > 0 && !/Auto/.test(JSON.stringify(systemLog)), systemLog);
  check("Automatik: zweiter Lauf legt nichts doppelt an", (await createDueCards()) === 0);

  const auto = await book(emil, "Auto Solo", addDays(today, 5), "09:00", { customerPhone: "+41 79 300 00 01" });
  await readCard(chef, soloCard!);
  as(chef);
  await run(() => karten.deleteStudentAction(form({ karte: soloCard! })));
  await createDueCards();
  check("Automatik: gelöschte Karte kommt nicht zurück", (await cardOf(solo.id)) === null && (await status())["Auto Solo"] === "geloescht", await status());
  await db.update(bookings).set({ startsAt: zurichToInstant(yesterday, "16:00"), endsAt: zurichToInstant(yesterday, "16:45") }).where(eq(bookings.id, auto.id));
  await createDueCards();
  check("Automatik: nach einer neuen Stunde wieder eine Karte", !!(await cardOf(auto.id)) && (await cardOf(solo.id)) === (await cardOf(auto.id)));

  as(emil);
  await run(() => karten.createMissingAction(form({ termin: kid2.id })));
  check("Sofort anlegen: bei ähnlicher Karte nur über die Prüfung", (await cardOf(kid2.id)) === null);
  await run(() => karten.createMissingAction(form({ termin: todays.id })));
  check("Sofort anlegen: ohne auf die Nacht zu warten", !!(await cardOf(todays.id)));
}

main()
  .catch((error) => {
    failures += 1;
    console.error(error);
  })
  .finally(async () => {
    await cleanup();
    await pool.end();
    console.log(failures === 0 ? "\nAlles in Ordnung." : `\n${failures} Fehler.`);
    process.exit(failures === 0 ? 0 : 1);
  });
