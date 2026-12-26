import type { Metadata } from "next";
import Link from "next/link";
import { accountingReport, bookedYears } from "@/lib/accounting";
import { requirePermission } from "@/lib/auth/guard";
import { formatPrice, monthName, todayInZurich } from "@/lib/time";
import { PeriodForm } from "./period-form";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Buchhaltung" };

/** Ein volles Jahr mit Tausenden Zeilen auf einer Seite wären mehrere Megabyte HTML. */
const PAGE_SIZE = 100;

type Params = Promise<{ jahr?: string; monat?: string; seite?: string }>;

export default async function BuchhaltungPage({ searchParams }: { searchParams: Params }) {
  await requirePermission("buchhaltung.ansehen");
  const params = await searchParams;

  const thisYear = Number(todayInZurich().slice(0, 4));
  const years = await bookedYears();

  const year = years.includes(Number(params.jahr)) ? Number(params.jahr) : thisYear;
  const monthRaw = Number(params.monat);
  const month = Number.isInteger(monthRaw) && monthRaw >= 1 && monthRaw <= 12 ? monthRaw : undefined;

  const report = await accountingReport(year, month);
  const label = month ? `${monthName(month)} ${year}` : String(year);
  const query = `jahr=${year}${month ? `&monat=${month}` : ""}`;

  // Nur die Liste ist auf Seiten verteilt; Summen und PDF/CSV umfassen immer
  // den ganzen Zeitraum.
  const pages = Math.max(1, Math.ceil(report.rows.length / PAGE_SIZE));
  const seite = Math.min(pages, Math.max(1, Number.parseInt(params.seite ?? "1", 10) || 1));
  const firstRow = (seite - 1) * PAGE_SIZE;
  const shownRows = report.rows.slice(firstRow, firstRow + PAGE_SIZE);
  const pageHref = (target: number) => `/team/buchhaltung?${query}&seite=${target}#termine`;

  return (
    <section className="shell py-10 md:py-14">
      <div className="lane">
        <h1 className="text-title">Buchhaltung</h1>
        <p className="text-slate mt-2 max-w-[62ch]">
          Auszüge für die Steuererklärung: Datum, Angebot, Betrag. Ohne Personendaten.
        </p>

        {/* key: nach „Anzeigen“ oder einem Klick auf einen Monat zeigt die
            Auswahl wieder, was unten steht. */}
        <PeriodForm key={query} years={years} year={year} month={month} />

        {/* Kennzahlen */}
        <dl className="grid gap-px bg-deep/12 border border-deep/12 rounded-[var(--radius-surface)] overflow-hidden grid-cols-2 lg:grid-cols-4 mt-10">
          <Tile label={`Umsatz ${label}`} value={`CHF ${formatPrice(report.totalRappen)}`} strong />
          <Tile label="Erbrachte Termine" value={String(report.rows.length)} />
          <Tile
            label="Noch ausstehend"
            value={report.openCount === 0 ? "—" : `CHF ${formatPrice(report.openRappen)}`}
            hint={report.openCount === 0 ? undefined : `${report.openCount} gebucht`}
          />
          <Tile
            label="Verrechenbare Ausfälle"
            value={
              report.chargeable.length === 0
                ? "—"
                : `CHF ${formatPrice(report.chargeableRappen)}`
            }
            hint={
              report.chargeable.length === 0
                ? undefined
                : `${report.chargeable.length} Stück, nicht im Umsatz`
            }
          />
        </dl>

        <p className="text-fine text-slate mt-6 max-w-[68ch]">
          Leistungsjournal, keine Zahlungsübersicht — gehört für die Steuererklärung mit den
          tatsächlichen Zahlungseingängen abgeglichen. Was noch fehlt, steht unter{" "}
          <Link href="/team/zahlungen" className="font-semibold underline underline-offset-4">
            Zahlungen
          </Link>
          . Belege zehn Jahre aufbewahren (Art. 958f
          OR); die Website selbst löscht Personendaten bereits nach 30 Tagen.
        </p>

        {/* Monate */}
        {!month && (
          <div className="mt-12">
            <h2 className="text-section mb-4">Nach Monat</h2>
            {report.byMonth.length === 0 ? (
              <p className="text-slate">In diesem Jahr hat noch kein Termin stattgefunden.</p>
            ) : (
              <div className="surface bg-paper max-w-2xl">
                {report.byMonth.map((entry) => (
                  <div
                    key={entry.month}
                    className="border-b border-deep/10 last:border-0 px-5 py-3.5 grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4"
                  >
                    <div className="min-w-0">
                      <a
                        href={`/team/buchhaltung?jahr=${year}&monat=${entry.month}`}
                        className="font-semibold underline-offset-4 hover:underline"
                      >
                        {monthName(entry.month)}
                      </a>
                      <span className="nums text-slate text-fine block sm:inline sm:ml-3">
                        {entry.count} {entry.count === 1 ? "Termin" : "Termine"}
                      </span>
                    </div>
                    <span className="nums font-bold text-right whitespace-nowrap">
                      CHF {formatPrice(entry.totalRappen)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Angebote */}
        <div className="mt-12">
          <h2 className="text-section mb-4">Nach Angebot</h2>
          {report.byLessonType.length === 0 ? (
            <p className="text-slate">Keine erbrachten Termine im gewählten Zeitraum.</p>
          ) : (
            <div className="surface bg-paper max-w-2xl">
              {report.byLessonType.map((entry) => (
                // Name und Anzahl teilen sich die linke Spalte, der Betrag
                // bleibt rechts und bricht nie um — mit der festen Spalte
                // von vorher schob „Verkehrskundeunterricht“ den Betrag auf
                // dem Telefon aus der Karte.
                <div
                  key={entry.name}
                  className="border-b border-deep/10 last:border-0 px-5 py-3.5 grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4"
                >
                  <div className="min-w-0">
                    <span className="font-semibold">{entry.name}</span>
                    <span className="nums text-slate text-fine block sm:inline sm:ml-3">
                      {entry.count} {entry.count === 1 ? "Termin" : "Termine"}
                    </span>
                  </div>
                  <span className="nums font-bold text-right whitespace-nowrap">
                    CHF {formatPrice(entry.totalRappen)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Einzelne Termine */}
        <div className="mt-12 scroll-mt-20" id="termine">
          <h2 className="text-section mb-4">
            Einzelne Termine{month ? ` — ${label}` : ""}
          </h2>
          {report.rows.length === 0 ? (
            <p className="text-slate">Keine erbrachten Termine im gewählten Zeitraum.</p>
          ) : (
            <>
              {pages > 1 && (
                <p className="text-fine text-slate mb-3">
                  Termine <span className="nums">{firstRow + 1}–{firstRow + shownRows.length}</span> von{" "}
                  <span className="nums">{report.rows.length}</span>. PDF und CSV enthalten alle.
                </p>
              )}
              <div className="surface bg-paper">
                {shownRows.map((row) => (
                  <div
                    key={row.reference}
                    className="border-b border-deep/10 px-5 py-3 grid gap-x-5 gap-y-0.5 sm:grid-cols-[7rem_1fr_auto] items-baseline"
                  >
                    <p className="nums text-fine">
                      {row.day.slice(8)}.{row.day.slice(5, 7)}.{row.day.slice(0, 4)}
                      <span className="text-slate"> {row.time}</span>
                    </p>
                    <p className="text-fine min-w-0">
                      <span className="font-semibold">{row.lessonName}</span>
                      <span className="text-slate"> · {row.staffName}</span>
                      <span className="nums text-slate"> · {row.reference}</span>
                      {row.promotionLabel && (
                        <span className="text-slate"> · {row.promotionLabel}</span>
                      )}
                      <Paid row={row} />
                    </p>
                    <p className="nums font-bold sm:text-right">CHF {formatPrice(row.amountRappen)}</p>
                  </div>
                ))}
              </div>
              {pages > 1 && (
                <nav aria-label="Seiten" className="mt-6 flex items-center justify-between gap-4">
                  {seite > 1 ? (
                    <Link href={pageHref(seite - 1)} className="btn btn-outline py-2 px-3.5 text-fine">
                      Frühere
                    </Link>
                  ) : (
                    <span />
                  )}
                  <p className="text-fine text-slate nums">
                    Seite {seite} von {pages}
                  </p>
                  {seite < pages ? (
                    <Link href={pageHref(seite + 1)} className="btn btn-outline py-2 px-3.5 text-fine">
                      Spätere
                    </Link>
                  ) : (
                    <span />
                  )}
                </nav>
              )}
            </>
          )}
        </div>

        {/* Kurzfristige Absagen und nicht erschienen */}
        {report.chargeable.length > 0 && (
          <div className="mt-12">
            <h2 className="text-section mb-2">Kurzfristige Absagen und nicht erschienen</h2>
            <p className="text-slate text-fine mb-4 max-w-[62ch]">
              Innert 24 Stunden von der Kundschaft abgesagt oder nicht erschienen, laut AGB
              verrechenbar. Oben nicht mitgezählt. Absagen durch die Fahrschule und Absagen nach
              einer Verschiebung durch die Fahrschule stehen hier nicht, erlassene Beträge ebenso
              wenig.
            </p>
            <div className="surface bg-paper">
              {report.chargeable.map((row) => (
                <div
                  key={row.reference}
                  className="border-b border-deep/10 px-5 py-3 grid gap-x-5 gap-y-0.5 sm:grid-cols-[7rem_1fr_auto] items-baseline"
                >
                  <p className="nums text-fine">
                    {row.day.slice(8)}.{row.day.slice(5, 7)}.{row.day.slice(0, 4)}
                    <span className="text-slate"> {row.time}</span>
                  </p>
                  <p className="text-fine min-w-0">
                    <span className="font-semibold">{row.lessonName}</span>
                    <span className="text-slate"> · {row.staffName}</span>
                    <span className="nums text-slate"> · {row.reference}</span>
                    {row.reason && <span className="text-slate"> · {row.reason}</span>}
                    <Paid row={row} />
                  </p>
                  <p className="nums text-slate sm:text-right">
                    CHF {formatPrice(row.amountRappen)}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function Paid({ row }: { row: { paidDay: string | null; paymentMethod: string | null } }) {
  if (!row.paidDay) return <span className="text-slate"> · offen</span>;
  return <span className="text-success"> · bezahlt{row.paymentMethod && ` (${row.paymentMethod})`}</span>;
}

function Tile({
  label,
  value,
  hint,
  strong,
}: {
  label: string;
  value: string;
  hint?: string;
  strong?: boolean;
}) {
  return (
    <div className="bg-paper p-5">
      <dt className="text-fine text-slate">{label}</dt>
      <dd
        className={`nums font-display leading-none mt-2 ${strong ? "text-3xl font-bold text-signal-ink" : "text-2xl font-bold"}`}
      >
        {value}
      </dd>
      {hint && <dd className="text-[0.72rem] text-slate mt-1.5">{hint}</dd>}
    </div>
  );
}
