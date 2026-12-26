import type { Metadata } from "next";
import Link from "next/link";
import { PaidButtons, SettleOldForm, WaiveButton } from "@/components/payment-forms";
import { requirePermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { openPayments } from "@/lib/payments";
import { telHref } from "@/lib/phone";
import { addDays, formatDate, formatPrice, todayInZurich, zurichDay, zurichTime } from "@/lib/time";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Offene Zahlungen" };

/** Ab so wenigen Tagen steht dabei, wann Name und Nummer gelöscht werden. */
const WARN_DAYS = 10;

export default async function ZahlungenPage() {
  const user = await requirePermission("kalender.ansehen");
  const seesEveryone = can(user.role, "verfuegbarkeit.alle");
  const manages = can(user.role, "kalender.verwalten");
  const { rows, count, rappen } = await openPayments(seesEveryone ? {} : { staffId: user.id });
  const today = todayInZurich();
  const warnFrom = addDays(today, WARN_DAYS);

  return (
    <section className="shell py-10 md:py-14">
      <div className="lane max-w-4xl">
        <h1 className="text-title">Offene Zahlungen</h1>
        <p className="text-slate mt-2 max-w-[62ch]">
          {count === 0
            ? "Alles bezahlt."
            : `${count === 1 ? "Ein Termin" : `${count} Termine`} noch nicht als bezahlt markiert, zusammen CHF ${formatPrice(rappen)}${seesEveryone ? "" : " bei dir"}.`}{" "}
          Tippe auf die Zahlungsart, sobald das Geld da ist.
        </p>

        {rows.length > 0 && (
          <ul className="surface bg-paper divide-y divide-rule mt-8">
            {rows.map((row) => {
              const reason =
                row.status === "abgesagt" ? "kurzfristig abgesagt" : row.noShowAt ? "nicht erschienen" : null;
              const purgeDay = zurichDay(row.purgeAfter);
              return (
                <li key={row.id} className="px-5 py-4 md:flex md:items-start md:justify-between md:gap-6">
                  <div className="min-w-0">
                    <p className="font-semibold leading-snug">
                      {row.customerName ?? row.reference}
                      <span className="nums"> CHF {formatPrice(row.priceRappen)}</span>
                    </p>
                    <p className="nums text-fine text-slate">
                      {formatDate(zurichDay(row.startsAt))}, {zurichTime(row.startsAt)} Uhr, {row.lessonName ?? "Termin"}
                      {seesEveryone && row.staffName && ` bei ${row.staffName}`}
                    </p>
                    {reason && <p className="text-fine font-semibold text-danger">{reason}, laut AGB verrechenbar</p>}
                    {row.customerPhone && (
                      <a href={telHref(row.customerPhone)} className="nums text-fine font-semibold text-signal-ink">
                        {row.customerPhone}
                      </a>
                    )}
                    {!row.customerName ? (
                      <p className="text-fine text-slate">Name und Nummer sind nach Ablauf der Frist gelöscht.</p>
                    ) : (
                      purgeDay <= warnFrom && (
                        <p className="text-fine text-amber-ink font-semibold">
                          Name und Nummer werden am {formatDate(purgeDay)} gelöscht.
                        </p>
                      )
                    )}
                  </div>
                  <div className="mt-3 md:mt-0 shrink-0 md:text-right">
                    <PaidButtons id={row.id} label={row.customerName ?? row.reference} />
                    {manages && (
                      <div className="flex flex-wrap gap-x-5 mt-2 md:justify-end">
                        {reason && <WaiveButton id={row.id} waived={false} />}
                        <Link
                          href={`/team/kalender/zahlung?id=${row.id}`}
                          className="text-fine font-semibold underline underline-offset-4"
                        >
                          Preis ändern
                        </Link>
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {count > rows.length && (
          <p className="text-fine text-slate mt-3">
            Hier stehen die {rows.length} neuesten. Ältere erscheinen, sobald du diese abgehakt hast.
          </p>
        )}

        {count > 0 && can(user.role, "buchhaltung.ansehen") && (
          <details className="mt-10">
            <summary className="cursor-pointer font-semibold">Alte Termine auf einmal abhaken</summary>
            <p className="text-slate text-fine mt-3 mb-4 max-w-[62ch]">
              Früher liess sich hier nicht festhalten, was bezahlt ist. Deshalb stehen auch längst bezahlte
              Termine noch in der Liste.
            </p>
            <SettleOldForm today={today} />
          </details>
        )}
      </div>
    </section>
  );
}
