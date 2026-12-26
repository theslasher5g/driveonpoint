import { telHref } from "@/lib/phone";
import { BookingMenu, type BookingMenuData } from "./booking-menu";

export type CoursePeopleData = {
  participants: {
    menu: BookingMenuData;
    name: string;
    phone: string | null;
    note: string | null;
    pending: boolean;
    noShow: boolean;
    warnings: string[];
  }[];
  waiting: { id: string; name: string; phone: string; notified: boolean }[];
};

/**
 * Wer in einem Kurs angemeldet ist und wer wartet, aufklappbar unter der
 * Kurskarte. Zugeklappt genügt "9 von 12": zwölf Karten untereinander
 * verdeckten den Rest des Tages.
 */
export function CoursePeople({ data, open }: { data: CoursePeopleData; open?: boolean }) {
  const { participants, waiting } = data;
  return (
    <details className="mt-1.5 text-fine" open={open}>
      <summary className="cursor-pointer font-semibold text-signal-ink">
        Personen
      </summary>
      <ul className="mt-1.5 divide-y divide-rule">
        {participants.map((person) => (
          <li key={person.menu.id} className="py-1 leading-snug">
            {/* Nur der Name teilt sich die Zeile mit dem Menü: in der schmalen
                Wochenspalte brach sonst auch die Telefonnummer um. */}
            <div className="flex items-start justify-between gap-1">
              <p className="font-semibold min-w-0 pt-1.5">{person.name}</p>
              <BookingMenu data={person.menu} />
            </div>
              {person.pending && <p className="font-semibold text-amber-ink">Unbestätigt</p>}
              {person.noShow && <p className="font-semibold text-danger">Nicht erschienen</p>}
              {person.warnings.map((warning) => (
                <p key={warning} className="font-semibold text-danger">
                  {warning}
                </p>
              ))}
              {person.phone && (
                <a
                  href={telHref(person.phone)}
                  className="tabular-nums text-signal-ink font-semibold block whitespace-nowrap"
                >
                  {person.phone}
                </a>
              )}
              {person.note && <p className="text-slate">{person.note}</p>}
          </li>
        ))}
      </ul>
      {waiting.length > 0 && (
        <>
          <p className="font-semibold mt-2 pt-2 border-t border-deep/20">Warteliste</p>
          <ul className="mt-1 space-y-1.5">
            {waiting.map((entry) => (
              <li key={entry.id} className="leading-snug">
                {entry.name}
                {entry.notified && <span className="text-slate">, über freien Platz informiert</span>}
                <a
                  href={telHref(entry.phone)}
                  className="tabular-nums text-signal-ink font-semibold block whitespace-nowrap"
                >
                  {entry.phone}
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}
