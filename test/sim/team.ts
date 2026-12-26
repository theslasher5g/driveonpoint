/**
 * Prüflauf für die Werkzeuge im Team-Bereich über die echten Server Actions:
 * Kundensuche, Zahlungen, Mails an die Fahrlehrpersonen, Ausfall einer Person.
 *
 * Aufruf: npm run pruefen:team
 *
 * ACHTUNG: schreibt in die Datenbank unter DATABASE_URL und räumt am Ende
 * auf. Nur gegen eine Entwicklungsdatenbank laufen lassen.
 */
import { createServer, type AddressInfo } from "node:net";
import { eq, inArray, like } from "drizzle-orm";
import { db, pool } from "@/lib/db";
import {
  auditLog,
  availabilityExceptions,
  availabilityRules,
  bookings,
  rateLimitHits,
  staff,
  staffLessonTypes,
} from "@/lib/db/schema";
import { accountingReport } from "@/lib/accounting";
import { lessonTypeBySlug, newCancelToken, newReference } from "@/lib/booking";
import { bookingColumns, bookingParts, partsOf, sessionColumns } from "@/lib/course-parts";
import { sessionSources } from "@/lib/course-dates";
import { openPayments } from "@/lib/payments";
import { smsHref } from "@/lib/phone";
import { affectedTerms, substitutesFor } from "@/lib/substitute";
import { addDays, todayInZurich, zurichToInstant, zurichWeekday } from "@/lib/time";
import * as kalender from "@/app/team/kalender/actions";
import * as krank from "@/app/team/kalender/krank/actions";
import * as suche from "@/app/team/suche/actions";
import * as zahlungen from "@/app/team/zahlungen/actions";
import * as absagen from "@/app/absagen/[token]/actions";
import { testkursAnlegen, testkursLoeschen } from "../testkurs";
import { RedirectSignal } from "./stubs/next-navigation";

process.env.SMTP_HOST = "127.0.0.1";
process.env.SMTP_SECURE = "false";

const MARK = "TEAMPRUEF";
let failures = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (!ok) failures += 1;
  console.log(`${ok ? "  OK  " : " FEHL "} ${label}${!ok && detail !== undefined ? `\n         ${JSON.stringify(detail)}` : ""}`);
}

const mails: { to: string; data: string }[] = [];
const smtp = createServer((socket) => {
  let inData = false;
  let buffer = "";
  let to = "";
  let body = "";
  socket.write("220 test\r\n");
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (let index = buffer.indexOf("\r\n"); index >= 0; index = buffer.indexOf("\r\n")) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (inData) {
        if (line === ".") {
          mails.push({ to, data: decode(body) });
          inData = false;
          body = "";
          socket.write("250 OK\r\n");
        } else body += `${line}\n`;
      } else if (line.startsWith("RCPT")) {
        to = line.replace(/^RCPT TO:\s*/i, "").replace(/[<>]/g, "");
        socket.write("250 OK\r\n");
      } else if (line.startsWith("DATA")) {
        inData = true;
        socket.write("354 go\r\n");
      } else if (line.startsWith("QUIT")) socket.end("221 bye\r\n");
      else socket.write("250 OK\r\n");
    }
  });
});
/** Quoted-printable genügt hier: gesucht wird nur nach einzelnen Wörtern. */
const decode = (body: string) =>
  body.replace(/=\n/g, "").replace(/(=[0-9A-F]{2})+/g, (run) => Buffer.from(run.replace(/=/g, ""), "hex").toString("utf8"));

type User = { id: string; name: string; role: "admin" | "manager" | "bearbeiter"; mustChangePassword: boolean };
const g = globalThis as unknown as { __simIp?: string; __simUser?: User };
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
  await db.delete(bookings).where(like(bookings.customerNote, `${MARK}%`));
  const ids = (await db.select({ id: staff.id }).from(staff).where(like(staff.name, `${MARK}%`))).map((row) => row.id);
  if (ids.length > 0) {
    await db.delete(bookings).where(inArray(bookings.staffId, ids));
    await db.delete(auditLog).where(inArray(auditLog.actorId, ids));
    await db.delete(availabilityRules).where(inArray(availabilityRules.staffId, ids));
    await db.delete(availabilityExceptions).where(inArray(availabilityExceptions.staffId, ids));
    await db.delete(staffLessonTypes).where(inArray(staffLessonTypes.staffId, ids));
    await db.delete(staff).where(inArray(staff.id, ids));
  }
  await testkursLoeschen();
  await db.delete(rateLimitHits);
}

async function main() {
  if (process.env.NODE_ENV === "production") throw new Error("Läuft nicht mit NODE_ENV=production.");
  await new Promise<void>((resolve) => smtp.listen(0, "127.0.0.1", resolve));
  process.env.SMTP_PORT = String((smtp.address() as AddressInfo).port);
  await cleanup();
  g.__simIp = "10.9.8.7";

  const fahrstunde = (await lessonTypeBySlug("fahrstunde"))!;
  const kurs = await testkursAnlegen();
  const person = async (key: string, role: User["role"]): Promise<User> => {
    const [row] = await db
      .insert(staff)
      .values({ name: `${MARK} ${key}`, email: `${key}@example.invalid`, passwordHash: "x", calendarToken: `${MARK}-${key}`, role, mustChangePassword: false })
      .returning();
    await db.insert(staffLessonTypes).values([fahrstunde, kurs].map((type) => ({ staffId: row.id, lessonTypeId: type.id })));
    return { id: row.id, name: row.name, role, mustChangePassword: false };
  };
  const anna = await person("anna", "bearbeiter");
  const beat = await person("beat", "bearbeiter");
  const chef = await person("chef", "manager");
  const admin = await person("admin", "admin");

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
        endsAt: new Date(startsAt.getTime() + fahrstunde.durationMinutes * 60_000),
        status: "bestaetigt",
        customerName: name,
        customerEmail: `${name.split(" ")[0].toLowerCase()}@example.invalid`,
        customerPhone: "+41 79 123 45 67",
        customerNote: MARK,
        priceRappen: 9000,
        purgeAfter: zurichToInstant(addDays(day, 30), "12:00"),
        ...extra,
      })
      .returning();
    return row;
  };
  const again = async (id: string) => (await db.select().from(bookings).where(eq(bookings.id, id)))[0];

  // --- Suche ---------------------------------------------------------------
  const next = addDays(today, 5);
  const lena = await book(anna, "Lena Zyxmeier", next, "09:00");
  await book(beat, "Lena Zyxhuber", next, "09:00", { customerPhone: "+41 76 987 65 43" });
  await book(beat, "Prozent 100%_Zyx", addDays(today, -3), "09:00", { customerPhone: "+49 170 5550011" });
  await book(anna, "Verfallen Zyx", next, "11:00", { status: "angefragt", confirmExpiresAt: new Date(Date.now() - 2 * 3_600_000) });
  await book(anna, "Gelöscht Zyx", addDays(today, -40), "09:00", { anonymisedAt: new Date(), priceRappen: 0 });
  const search = async (text: string) => {
    const state = await suche.searchAction({}, form({ suche: text }));
    return { ...state, names: [...(state.upcoming ?? []), ...(state.past ?? [])].map((hit) => hit.name).sort() };
  };
  as(chef);
  const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  let hits = await search("zyxmeier LENA");
  check("Suche: Wörter in beliebiger Reihenfolge und Schreibweise", same(hits.names, ["Lena Zyxmeier"]), hits.names);
  hits = await search("076 987 65");
  check("Suche: angefangene Nummer mit führender Null", same(hits.names, ["Lena Zyxhuber"]), hits.names);
  hits = await search("+41 (0)76 987 65 43");
  check("Suche: Nummer mit Vorwahl und (0)", same(hits.names, ["Lena Zyxhuber"]), hits.names);
  hits = await search("+41 076 987 65 43");
  check("Suche: Vorwahl und Null zugleich", same(hits.names, ["Lena Zyxhuber"]), hits.names);
  hits = await search("0041769876543");
  check("Suche: Nummer mit 0041", same(hits.names, ["Lena Zyxhuber"]), hits.names);
  hits = await search("100%_zyx");
  check("Suche: % und _ sind keine Platzhalter", same(hits.names, ["Prozent 100%_Zyx"]), hits.names);
  hits = await search("%%%");
  check("Suche: nur Platzhalter findet nicht alles", hits.names.length === 0, hits.names);
  hits = await search(lena.reference.toLowerCase());
  check("Suche: Referenz", same(hits.names, ["Lena Zyxmeier"]), hits.names);
  hits = await search("zyx");
  check("Suche: weder verfallene Anfragen noch gelöschte Angaben", same(hits.names, ["Lena Zyxmeier", "Lena Zyxhuber", "Prozent 100%_Zyx"]), hits.names);
  check("Suche: ein Buchstabe ist zu wenig", !!(await search("z")).error);
  as(anna);
  hits = await search("zyx");
  check("Suche: Fahrlehrperson sieht nur eigene Termine", same(hits.names, ["Lena Zyxmeier"]), hits.names);
  check("Suche: ohne Verschieben für Fahrlehrpersonen", hits.upcoming?.[0]?.movable === false);

  // --- Zahlungen -------------------------------------------------------------
  const past = addDays(today, -4);
  const held = await book(anna, "Gehalten", past, "08:00");
  const missed = await book(anna, "Gefehlt", past, "10:00", { noShowAt: new Date() });
  const late = await book(anna, "Kurzfristig", past, "12:00", { status: "abgesagt", cancelledBy: "kundschaft", cancelledAt: zurichToInstant(past, "09:00") });
  await book(anna, "Frühzeitig", past, "14:00", { status: "abgesagt", cancelledBy: "kundschaft", cancelledAt: zurichToInstant(addDays(past, -3), "09:00") });
  await book(anna, "Vonuns", past, "15:00", { status: "abgesagt", cancelledBy: "fahrschule", cancelledAt: zurichToInstant(past, "09:00") });
  await book(anna, "Umgelegt", past, "16:00", { status: "abgesagt", cancelledBy: "kundschaft", movedBy: "fahrschule", cancelledAt: zurichToInstant(past, "09:00") });
  await book(anna, "Gratis", past, "17:00", { priceRappen: 0 });
  const open = async (who = anna) => (await openPayments({ staffId: who.id })).rows.map((row) => row.customerName ?? "").sort();
  check("Offen: gehalten, gefehlt, kurzfristig abgesagt — sonst nichts", same(await open(), ["Gehalten", "Gefehlt", "Kurzfristig"]), await open());

  as(beat);
  let paid = await zahlungen.markPaidAction({}, form({ id: held.id, art: "twint" }));
  check("Zahlung: fremder Termin bleibt gesperrt", !!paid.error && !(await again(held.id)).paidAt, paid);
  as(anna);
  paid = await zahlungen.markPaidAction({}, form({ id: held.id, art: "bitcoin" }));
  check("Zahlung: unbekannte Zahlungsart abgelehnt", !!paid.error);
  paid = await zahlungen.markPaidAction({}, form({ id: held.id, art: "twint" }));
  let row = await again(held.id);
  check("Zahlung: eigener Termin bezahlt mit TWINT", !!paid.ok && !!row.paidAt && row.paymentMethod === "twint", paid);
  paid = await zahlungen.markPaidAction({}, form({ id: held.id, art: "bar" }));
  check("Zahlung: zweites Abhaken ändert nichts", !!paid.error && (await again(held.id)).paymentMethod === "twint");
  const denied = await run(() => zahlungen.changePriceAction({}, form({ id: missed.id, preis: "1" })));
  check("Preis: Fahrlehrperson darf ihn nicht ändern", !!denied.thrown || !!denied.redirect, denied);
  check("Erlassen: Fahrlehrperson darf nicht", !!(await run(() => zahlungen.toggleWaivedAction({}, form({ id: missed.id, erlassen: "ja" })))).thrown);

  as(chef);
  check("Preis: bezahlter Termin gesperrt", !!(await zahlungen.changePriceAction({}, form({ id: held.id, preis: "50" }))).error);
  for (const bad of ["", "-5", "abc", "10.123", "99999", "1e3"]) {
    check(`Preis: „${bad}“ abgelehnt`, !!(await zahlungen.changePriceAction({}, form({ id: late.id, preis: bad }))).error);
  }
  await zahlungen.changePriceAction({}, form({ id: late.id, preis: "1'045,50" }));
  check("Preis: 1'045,50 verstanden", (await again(late.id)).priceRappen === 104_550);
  await zahlungen.toggleWaivedAction({}, form({ id: missed.id, erlassen: "ja" }));
  check("Erlassen: nicht mehr offen", same(await open(), ["Kurzfristig"]), await open());
  check("Erlassen: erbrachter Termin lässt sich nicht erlassen", !!(await zahlungen.toggleWaivedAction({}, form({ id: lena.id, erlassen: "ja" }))).error);
  const report = await accountingReport(Number(past.slice(0, 4)), Number(past.slice(5, 7)));
  const inReport = report.chargeable.map((entry) => entry.reference);
  check("Buchhaltung: Erlassenes fehlt, Kurzfristiges steht drin", !inReport.includes(missed.reference) && inReport.includes(late.reference));
  check("Buchhaltung: Zahlungsart steht im Journal", report.rows.find((entry) => entry.reference === held.reference)?.paymentMethod === "TWINT");
  await kalender.toggleNoShowAction(form({ id: missed.id }));
  row = await again(missed.id);
  check("Doch erschienen: Erlass fällt weg, Termin ist wieder offen", !row.noShowAt && !row.chargeWaivedAt && (await open()).includes("Gefehlt"));
  await zahlungen.undoPaidAction({}, form({ id: held.id }));
  check("Zahlung: zurückgenommen", !(await again(held.id)).paidAt);
  check("Abhaken: Leitung ohne Buchhaltung darf nicht", !!(await run(() => zahlungen.settleOldAction({}, form({ vor: today })))).thrown);
  as(admin);
  await zahlungen.settleOldAction({}, form({ vor: past }));
  check("Abhaken: der Stichtag selbst bleibt offen", (await open()).includes("Gehalten"));
  await zahlungen.settleOldAction({}, form({ vor: addDays(past, 1) }));
  check("Abhaken: alles vor dem Stichtag erledigt", (await open()).length === 0, await open());

  // --- Mails an die Fahrlehrperson -------------------------------------------
  const inbox = (who: string) => mails.filter((mail) => mail.to.startsWith(who));
  const far = addDays(today, 6);
  const first = await book(anna, "Mirjam Geheimname", far, "08:00");
  mails.length = 0;
  await run(() => absagen.cancelBookingAction(form({ token: first.cancelToken })));
  let mail = inbox("anna")[0]?.data ?? "";
  check("Mail: Absage der Kundschaft geht an die Fahrlehrperson", mail.includes("Mirjam") && mail.includes("Termin abgesagt"));
  check("Mail: ohne Nachnamen, Nummer und Adresse", !!mail && !mail.includes("Geheimname") && !mail.includes("123 45 67") && !mail.includes("mirjam@"));
  const second = await book(chef, "Selbst", far, "08:00");
  const third = await book(anna, "Leise", far, "10:00");
  mails.length = 0;
  as(chef);
  await run(() => kalender.cancelByStaffAction(form({ id: second.id })));
  check("Mail: wer selbst absagt, bekommt keine", inbox("chef").length === 0 && inbox("selbst").length === 1, mails.map((entry) => entry.to));
  await db.update(staff).set({ bookingMails: false }).where(eq(staff.id, anna.id));
  await run(() => kalender.cancelByStaffAction(form({ id: third.id })));
  check("Mail: abgeschaltet heisst keine", inbox("anna").length === 0 && inbox("leise").length === 1);
  await db.update(staff).set({ bookingMails: true }).where(eq(staff.id, anna.id));

  // --- Jemand fällt aus --------------------------------------------------------
  const sick = addDays(today, 8);
  const one = await book(anna, "Krank Eins", sick, "09:00");
  const two = await book(anna, "Krank Zwei", sick, "14:00", { customerEmail: null });
  const other = await book(anna, "Anderer Tag", addDays(sick, 1), "09:00");
  // Beat ist um 14 Uhr frei, aber nur mit zu wenig Pause davor.
  const pause = fahrstunde.bufferMinutes;
  const before = zurichToInstant(sick, "14:00").getTime() - fahrstunde.durationMinutes * 60_000 - Math.max(0, pause - 5) * 60_000;
  await book(beat, "Knapp davor", sick, "12:00", {
    startsAt: new Date(before),
    endsAt: new Date(before + fahrstunde.durationMinutes * 60_000),
  });
  const range = { staffId: anna.id, from: sick, to: sick };
  let found = await affectedTerms(range);
  check("Ausfall: genau die Termine dieses Tages", same(found.terms.map((term) => term.id), [one.id, two.id]), found.terms.length);
  const who = async (id: string) =>
    (await substitutesFor(found.terms.find((term) => term.id === id)!, anna.id)).filter((entry) => entry.name.startsWith(MARK));
  check("Ausfall: Vertretung nur, wer frei ist (Pause zählt)", pause <= 5 || !(await who(two.id)).some((entry) => entry.id === beat.id));
  const forOne = await who(one.id);
  check("Ausfall: Beat kann um 9, aber ohne eingetragene Zeit", forOne.some((entry) => entry.id === beat.id && entry.outsideHours), forOne);

  as(beat);
  check("Ausfall: Fahrlehrperson darf nicht umteilen", !!(await run(() => krank.resolveAbsenceAction({}, form({ person: anna.id, von: sick, bis: sick })))).thrown);
  as(chef);
  await Promise.all([1, 2].map(() => krank.markAbsentAction(form({ person: anna.id, von: sick, bis: sick }))));
  const absences = await db.select().from(availabilityExceptions).where(eq(availabilityExceptions.staffId, anna.id));
  check("Ausfall: Abwesenheit auch bei Doppelklick nur einmal", absences.length === 1, absences.length);
  mails.length = 0;
  let state = await krank.resolveAbsenceAction({}, form({
    person: anna.id, von: sick, bis: sick,
    [`wahl-${one.id}`]: beat.id,
    [`wahl-${two.id}`]: "absagen",
    [`wahl-${other.id}`]: "absagen",
  }));
  check("Ausfall: einer übergeben, einer abgesagt", state.handedOver === 1 && state.cancelled === 1 && !state.failed?.length, state);
  check("Ausfall: Termin liegt bei der Vertretung", (await again(one.id)).staffId === beat.id);
  check("Ausfall: ohne Mailadresse auf der Anrufliste", state.calls?.length === 1 && state.calls[0].name === "Krank Zwei", state.calls);
  check("Ausfall: Termin eines anderen Tages lässt sich nicht unterschieben", (await again(other.id)).status === "bestaetigt");
  check("Ausfall: Vertretung bekommt eine Mail", inbox("beat").some((entry) => entry.data.includes("übernimmst")), inbox("beat").length);

  // Doppelt vergeben: zwei Kranke, eine Vertretung.
  const three = await book(anna, "Doppelt A", addDays(sick, 2), "09:00");
  await book(beat, "Doppelt B", addDays(sick, 2), "09:00");
  state = await krank.resolveAbsenceAction({}, form({ person: anna.id, von: addDays(sick, 2), bis: addDays(sick, 2), [`wahl-${three.id}`]: beat.id }));
  check("Ausfall: besetzte Vertretung wird abgelehnt", state.failed?.length === 1 && (await again(three.id)).staffId === anna.id, state);

  // Wer selbst abwesend ist, kommt als Vertretung nicht in Frage.
  const four = await book(anna, "Beide weg", addDays(sick, 3), "09:00");
  await krank.markAbsentAction(form({ person: beat.id, von: addDays(sick, 3), bis: addDays(sick, 3) }));
  found = await affectedTerms({ staffId: anna.id, from: addDays(sick, 3), to: addDays(sick, 3) });
  check("Ausfall: abwesende Vertretung wird nicht vorgeschlagen", !(await who(four.id)).some((entry) => entry.id === beat.id));
  state = await krank.resolveAbsenceAction({}, form({ person: anna.id, von: addDays(sick, 3), bis: addDays(sick, 3), [`wahl-${four.id}`]: beat.id }));
  check("Ausfall: abwesende Vertretung wird auch beim Absenden abgelehnt", state.failed?.length === 1 && (await again(four.id)).staffId === anna.id, state);

  // Ganzer Kurs, einmal als einzelnes Datum, einmal aus einer Serie.
  for (const kind of ["Datum", "Serie"] as const) {
    const start = addDays(sick, kind === "Datum" ? 5 : 13);
    const further = [{ offset: 1, start: "18:00", end: "20:00" }];
    const parts = partsOf(start, "18:00", "20:00", further);
    if (kind === "Datum") {
      await db.insert(availabilityExceptions).values({ staffId: anna.id, lessonTypeId: kurs.id, day: start, startTime: "18:00", endTime: "20:00", available: true, ...sessionColumns(further) });
    } else {
      await db.insert(availabilityRules).values({ staffId: anna.id, lessonTypeId: kurs.id, weekday: zurichWeekday(start), startTime: "18:00", endTime: "20:00", validFrom: start, ...sessionColumns(further) });
    }
    const group = [];
    for (const name of ["Kurs A", "Kurs B"]) {
      group.push(await book(anna, name, start, "18:00", { lessonTypeId: kurs.id, ...bookingColumns(parts) }));
    }
    // Krank am 2. Kurstag, der Kurs hat noch nicht begonnen.
    const day = addDays(start, 1);
    found = await affectedTerms({ staffId: anna.id, from: day, to: day });
    check(`Kurs (${kind}): am 2. Kurstag gefunden, ein Eintrag mit zwei Personen`, found.terms.length === 1 && found.terms[0].participants.length === 2);
    const id = found.terms[0]?.id ?? "";
    state = await krank.resolveAbsenceAction({}, form({ person: anna.id, von: day, bis: day, [`wahl-${id}`]: "absagen" }));
    check(`Kurs (${kind}): Absagen geht hier nicht aus Versehen`, !!state.error && (await again(group[0].id)).status === "bestaetigt", state);
    state = await krank.resolveAbsenceAction({}, form({ person: anna.id, von: day, bis: day, [`wahl-${id}`]: beat.id }));
    const after = await Promise.all(group.map((entry) => again(entry.id)));
    check(`Kurs (${kind}): alle Anmeldungen bei der Vertretung, Kurstage unverändert`, after.every((entry) => entry.staffId === beat.id && bookingParts(entry).length === 2), state);
    const sources = await sessionSources(kurs.id, start, "18:00");
    const owners = [...sources.dates, ...sources.rules].map((entry) => entry.staffId);
    check(`Kurs (${kind}): Kurstermin steht nur noch bei der Vertretung`, owners.length === 1 && owners[0] === beat.id, owners);
    if (kind === "Serie") {
      const week = await sessionSources(kurs.id, addDays(start, 7), "18:00");
      check("Kurs (Serie): nächste Woche weiter bei der bisherigen Person", week.rules.length === 1 && week.rules[0].staffId === anna.id);
    }
  }

  // Laufender Kurs: nicht als Ganzes umteilbar.
  const running = partsOf(addDays(today, -1), "18:00", "20:00", [{ offset: 1, start: "23:00", end: "23:58" }]);
  if (running[1].endsAt > new Date()) {
    await book(anna, "Mittendrin", addDays(today, -1), "18:00", { lessonTypeId: kurs.id, ...bookingColumns(running) });
    found = await affectedTerms({ staffId: anna.id, from: today, to: today });
    const term = found.terms.find((entry) => entry.started);
    check("Kurs: laufender Kurs erscheint, ohne Vertretung für den ganzen Kurs", !!term && (await substitutesFor(term, anna.id)).length === 0);
  }

  // --- SMS ---------------------------------------------------------------------
  check("SMS: Handynummer", smsHref("079 123 45 67", "Hallo & bis gleich") === "sms:+41791234567?&body=Hallo%20%26%20bis%20gleich");
  check("SMS: Festnetz bekommt keinen Link", smsHref("+41 61 222 33 44", "x") === null);

}

main()
  .catch((error) => {
    failures += 1;
    console.error(error);
  })
  .finally(async () => {
    await cleanup();
    smtp.close();
    await pool.end();
    console.log(failures === 0 ? "\nAlles in Ordnung." : `\n${failures} Fehler.`);
    process.exit(failures === 0 ? 0 : 1);
  });
