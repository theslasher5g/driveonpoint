/**
 * Prüflauf für die Ausbildungskarten über die echten Server Actions:
 * Zuordnung, Zugriff, Einträge, Aufbewahrung.
 *
 * Aufruf: npm run pruefen:karten
 *
 * ACHTUNG: schreibt in die Datenbank unter DATABASE_URL, führt dort auch den
 * Löschlauf aus und räumt am Ende auf. Nur gegen eine Entwicklungsdatenbank.
 */
import { eq, inArray, like, sql } from "drizzle-orm";
import { db, pool } from "@/lib/db";
import { auditLog, bookings, staff, studentEntries, students } from "@/lib/db/schema";
import { lessonTypeBySlug, newCancelToken, newReference } from "@/lib/booking";
import { bookingColumns, partsOf } from "@/lib/course-parts";
import { purgeExpiredCustomerData, runRetention } from "@/lib/retention";
import { bookingForCard, customersWithoutCard, listStudents, readCard, totals } from "@/lib/students";
import { TRAINING_ITEMS } from "@/lib/training-plan";
import { addDays, todayInZurich, zurichToInstant } from "@/lib/time";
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
  const left = (await db.select({ id: students.id }).from(students).where(like(students.name, `${MARK}%`))).map((entry) => entry.id);
  check("Frist: nach zwei Jahren gelöscht, vorher nicht", same(left, [recent.id, lesson.id]), { left, expired: expired.id });
  check("Frist: Termin bleibt namenlos bestehen", (await again(overBooking.id)).studentId === null && (await again(oldBooking.id)).studentId === lesson.id);

  // --- Protokoll und Löschen von Hand ------------------------------------------------------
  const log = JSON.stringify(await db.select({ detail: auditLog.detail }).from(auditLog).where(inArray(auditLog.actorId, [anna.id, beat.id])));
  check("Protokoll: ohne Namen und Nummern der Kundschaft", !/Lena|Meier|111 22 33|Kreisel/i.test(log), log.slice(0, 300));
  as(chef);
  await run(() => karten.createMissingAction(form({})));
  check("Alle anlegen: danach fehlt niemand", (await customersWithoutCard(chef)).filter((entry) => [anna.id, beat.id].includes(entry.staffId ?? "")).length === 0);
  await run(() => karten.deleteStudentAction(form({ karte: lenaId })));
  check("Löschen: Karte weg, Termine bleiben", (await readCard(chef, lenaId)) === null && (await again(planned.id)).status === "bestaetigt" && (await again(planned.id)).studentId === null);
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
