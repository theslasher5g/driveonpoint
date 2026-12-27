import type { BookingMenuData, CourseMenuData } from "@/components/booking-menu";
import type { CoursePeopleData } from "@/components/course-people";
import { describeHistory, type CustomerHistory } from "@/lib/customer-history";
import { env } from "@/lib/env";
import { smsHref } from "@/lib/phone";
import { reviewAskable } from "@/lib/reviews";
import { site } from "@/lib/site";
import { formatDayLong, todayInZurich, zurichDay, zurichTime } from "@/lib/time";

type Row = {
  id: string;
  status: string;
  startsAt: Date;
  endsAt: Date;
  /** Beginn des ganzen Termins, bei Kursen der 1. Kurstag. */
  beginsAt: Date;
  lastStartsAt: Date;
  noShowAt: Date | null;
  staffId: string | null;
  customerName: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  reviewConsent: boolean;
  reviewRequestedAt: Date | null;
  lessonSlug: string | null;
};

export type Viewer = { id: string; name: string; manages: boolean };

/**
 * Was die angemeldete Person mit einem Termin tun darf — an einer Stelle,
 * damit Übersicht, Woche und Monat dasselbe Menü zeigen. Geprüft wird jede
 * Aktion nochmals auf dem Server.
 */
export function bookingMenuData(entry: Row, viewer: Viewer): BookingMenuData {
  const now = Date.now();
  const mine = viewer.manages || entry.staffId === viewer.id;
  const pending = entry.status === "angefragt";
  const started = entry.beginsAt.getTime() <= now;
  const soon = zurichDay(entry.startsAt) === todayInZurich() && entry.endsAt.getTime() > now;
  return {
    id: entry.id,
    customerName: entry.customerName,
    when: `${formatDayLong(zurichDay(entry.beginsAt))}, ${zurichTime(entry.beginsAt)} Uhr`,
    hasEmail: !!entry.customerEmail,
    started,
    manages: viewer.manages,
    noShow: started && !pending && mine ? (entry.noShowAt ? "markiert" : "offen") : null,
    review: reviewAskable(entry) && mine,
    payment: !pending && mine,
    // Nothilfe ist kein Fahrunterricht und kommt nicht auf die Karte.
    card: !pending && mine && entry.lessonSlug !== "nothilfekurs",
    late: soon && mine && entry.customerPhone ? lateSms(entry.customerPhone, entry.customerName, viewer.name) : null,
  };
}

const first = (name: string | null) => name?.trim().split(/\s+/)[0] ?? "";

function lateSms(phone: string, customerName: string | null, staffName: string): string | null {
  const greeting = `Hallo ${first(customerName)}`.trim();
  return smsHref(
    phone,
    `${greeting}, hier ist ${first(staffName)} von ${site.name}. Ich komme etwa 10 Minuten später. Bis gleich!`,
  );
}

/**
 * In schmalen Spalten die übliche Kurzform — "Verkehrskundeunterricht"
 * brach dort sonst über drei Zeilen um.
 */
export function shortLesson(name: string): string {
  if (name === "Verkehrskundeunterricht") return "VKU";
  // Weiche Trennstellen an der Wortfuge: die Spalte trennt nur dort
  // (hyphens: manual), statt "Schnupperstun-de".
  return name
    .replace("Schnupperstunde", "Schnupper\u00ADstunde")
    .replace("Nothilfekurs", "Nothilfe\u00ADkurs")
    .replace("Fahrstunde", "Fahr\u00ADstunde");
}

/**
 * Trennt Einzeltermine von Kursen und fasst die Anmeldungen desselben
 * Kurstags zusammen: zwölf gleiche Karten untereinander zeigten nicht,
 * wie voll der Kurs ist.
 */
export function groupCourses<
  T extends { staffId: string | null; lessonTypeId: string | null; lessonCapacity: number | null; startsAt: Date },
>(entries: T[]): { singles: T[]; courses: { key: string; entries: T[] }[] } {
  const singles: T[] = [];
  const courses = new Map<string, T[]>();
  for (const entry of entries) {
    if ((entry.lessonCapacity ?? 1) <= 1) {
      singles.push(entry);
      continue;
    }
    const key = `${entry.staffId}|${entry.lessonTypeId}|${entry.startsAt.toISOString()}`;
    courses.set(key, [...(courses.get(key) ?? []), entry]);
  }
  return { singles, courses: [...courses.entries()].map(([key, list]) => ({ key, entries: list })) };
}

type CourseRow = Row & {
  lessonTypeId: string | null;
  lessonName: string | null;
  lessonSlug: string | null;
  lessonCapacity: number | null;
  customerNote: string | null;
};

export type CourseData = {
  /** "VKU 9/12" */
  title: string;
  waitingLabel: string | null;
  menu: CourseMenuData | null;
  people: CoursePeopleData;
};

/** Eine Kurskarte aus allen Anmeldungen desselben Kurstags (siehe groupCourses). */
export function courseData(
  entries: CourseRow[],
  viewer: Viewer,
  histories: Map<string, CustomerHistory>,
  waitlist: { id: string; lessonTypeId: string; startsAt: Date; name: string; phone: string; notifiedAt: Date | null }[],
): CourseData {
  const [first] = entries;
  const now = Date.now();
  const capacity = first.lessonCapacity ?? entries.length;
  const started = first.beginsAt.getTime() <= now;
  const waiting = waitlist.filter(
    (entry) => entry.lessonTypeId === first.lessonTypeId && entry.startsAt.getTime() === first.beginsAt.getTime(),
  );
  const add = new URLSearchParams({
    angebot: first.lessonSlug ?? "",
    person: first.staffId ?? "",
    tag: zurichDay(first.beginsAt),
    zeit: zurichTime(first.beginsAt),
  });
  return {
    title: `${shortLesson(first.lessonName ?? "Kurs")} ${entries.length}/${capacity}`,
    waitingLabel: waiting.length > 0 ? `${waiting.length} auf der Warteliste` : null,
    menu: viewer.manages
      ? {
          id: first.id,
          started,
          review: !!env.googleReviewUrl && first.lastStartsAt.getTime() <= now,
          addHref: !started && entries.length < capacity ? `/team/kalender/erfassen?${add}` : null,
        }
      : null,
    people: {
      participants: entries.map((entry) => ({
        menu: bookingMenuData(entry, viewer),
        name: entry.customerName ?? "Angaben gelöscht",
        phone: entry.customerPhone,
        note: entry.customerNote,
        pending: entry.status === "angefragt",
        noShow: !!entry.noShowAt,
        warnings: describeHistory(histories.get(entry.id), { course: true }).warnings,
      })),
      waiting: waiting.map(({ id, name, phone, notifiedAt }) => ({ id, name, phone, notified: !!notifiedAt })),
    },
  };
}
