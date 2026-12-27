"use server";

import { assertPermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { searchCustomers } from "@/lib/customer-search";
import { consume } from "@/lib/rate-limit";
import { formatDayLong, zurichDay, zurichTime } from "@/lib/time";

export type SearchResult = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  when: string;
  lessonName: string;
  staffName: string | null;
  note: string | null;
  cancelled: boolean;
  /** Woche im Kalender. */
  day: string;
  movable: boolean;
  card: boolean;
};

export type SearchState = {
  query?: string;
  error?: string;
  upcoming?: SearchResult[];
  past?: SearchResult[];
  waiting?: SearchResult[];
};

/**
 * Als Server-Aktion, nicht als Adresse mit "?q=…": der gesuchte Name stünde
 * sonst im Verlauf des Browsers und im Protokoll des Webservers.
 */
export async function searchAction(_previous: SearchState, formData: FormData): Promise<SearchState> {
  const user = await assertPermission("kalender.ansehen");
  const query = String(formData.get("suche") ?? "").slice(0, 80).trim();
  if (!query) return {};

  const verdict = await consume(`kundensuche:${user.id}`, 200, 3600);
  if (!verdict.ok) return { query, error: "Sehr viele Suchen in kurzer Zeit. Bitte warte ein paar Minuten." };

  const seesEveryone = can(user.role, "verfuegbarkeit.alle");
  const manages = can(user.role, "kalender.verwalten");
  const found = await searchCustomers(query, seesEveryone ? undefined : user.id);
  if (!found) return { query, error: "Bitte gib mindestens zwei Buchstaben oder drei Ziffern ein." };

  const when = (at: Date) => `${formatDayLong(zurichDay(at))}, ${zurichTime(at)} Uhr`;
  const toResult = (hit: (typeof found.upcoming)[number]): SearchResult => {
    const cancelled = hit.status === "abgesagt";
    return {
      id: hit.id,
      name: hit.name,
      phone: hit.phone,
      email: hit.email,
      when: when(hit.startsAt),
      lessonName: hit.lessonName,
      staffName: seesEveryone ? hit.staffName : null,
      note: cancelled
        ? hit.cancelledBy === "fahrschule"
          ? "von uns abgesagt"
          : "abgesagt"
        : hit.noShow
          ? "nicht erschienen"
          : hit.status === "angefragt"
            ? "unbestätigt"
            : null,
      cancelled,
      day: zurichDay(hit.startsAt),
      movable: manages && !cancelled && hit.startsAt.getTime() > Date.now(),
      card: !cancelled && hit.status !== "angefragt" && hit.lessonSlug !== "nothilfekurs",
    };
  };

  return {
    query,
    upcoming: found.upcoming.map(toResult),
    past: found.past.map(toResult),
    waiting: found.waiting.map((entry) => ({
      id: entry.id,
      name: entry.name,
      phone: entry.phone,
      email: null,
      when: when(entry.startsAt),
      lessonName: entry.lessonName,
      staffName: null,
      note: "auf der Warteliste",
      cancelled: false,
      day: zurichDay(entry.startsAt),
      movable: false,
      card: false,
    })),
  };
}
