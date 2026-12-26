import type { Metadata } from "next";
import Link from "next/link";
import { and, eq, ne } from "drizzle-orm";
import { PaidButtons, PriceForm, UndoPaidButton, WaiveButton } from "@/components/payment-forms";
import { requirePermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { db } from "@/lib/db";
import { bookings, lessonTypes } from "@/lib/db/schema";
import { paymentLabel } from "@/lib/payment-methods";
import { formatDate, formatDayLong, formatPrice, zurichDay, zurichTime } from "@/lib/time";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Zahlung" };

export default async function ZahlungPage({ searchParams }: { searchParams: Promise<{ id?: string }> }) {
  const user = await requirePermission("kalender.ansehen");
  const manages = can(user.role, "kalender.verwalten");
  const { id = "" } = await searchParams;

  const [entry] = /^[0-9a-f-]{36}$/i.test(id)
    ? await db
        .select({
          reference: bookings.reference,
          startsAt: bookings.startsAt,
          status: bookings.status,
          noShowAt: bookings.noShowAt,
          customerName: bookings.customerName,
          priceRappen: bookings.priceRappen,
          promotion: bookings.appliedPromotionLabel,
          paidAt: bookings.paidAt,
          paymentMethod: bookings.paymentMethod,
          chargeWaivedAt: bookings.chargeWaivedAt,
          lessonName: lessonTypes.name,
        })
        .from(bookings)
        .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
        .where(
          and(
            eq(bookings.id, id),
            ne(bookings.status, "angefragt"),
            manages ? undefined : eq(bookings.staffId, user.id),
          ),
        )
        .limit(1)
    : [];

  if (!entry) {
    return (
      <section className="shell py-10 md:py-14">
        <div className="lane max-w-2xl">
          <p className="notice notice-error">Diesen Termin gibt es nicht, oder er gehört nicht dir.</p>
          <BackLinks />
        </div>
      </section>
    );
  }

  const day = zurichDay(entry.startsAt);
  const missed = entry.status === "abgesagt" || !!entry.noShowAt;
  const waived = missed && !!entry.chargeWaivedAt;
  const method = paymentLabel(entry.paymentMethod);

  return (
    <section className="shell py-10 md:py-14">
      <div className="lane max-w-2xl">
        <h1 className="text-title">Zahlung</h1>

        <div className="surface bg-paper p-5 md:p-6 mt-6">
          <p className="font-bold text-lg">{entry.customerName ?? entry.reference}</p>
          <p className="nums text-slate">
            {entry.lessonName ?? "Termin"}, {formatDayLong(day)}, {zurichTime(entry.startsAt)} Uhr
          </p>
          {missed && (
            <p className="text-fine font-semibold text-danger mt-1">
              {entry.status === "abgesagt" ? "Abgesagt" : "Nicht erschienen"}
            </p>
          )}
          <p className="nums font-display text-3xl font-bold mt-4">CHF {formatPrice(entry.priceRappen)}</p>
          {entry.promotion && <p className="text-fine text-slate mt-1">Mit Aktion: {entry.promotion}</p>}

          <div className="mt-5 pt-5 border-t border-rule">
            {entry.paidAt ? (
              <>
                <p className="font-semibold text-success mb-2">
                  Bezahlt{method && ` mit ${method}`}, erfasst am {formatDate(zurichDay(entry.paidAt))}
                </p>
                <UndoPaidButton id={id} />
              </>
            ) : waived ? (
              <>
                <p className="font-semibold mb-2">Betrag erlassen</p>
                {manages && <WaiveButton id={id} waived />}
              </>
            ) : (
              <>
                <p className="font-semibold mb-3">Bezahlt mit</p>
                <PaidButtons id={id} label={entry.customerName ?? entry.reference} />
                {manages && missed && (
                  <div className="mt-4">
                    <WaiveButton id={id} waived={false} />
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {manages && !entry.paidAt && !waived && (
          <div className="mt-8">
            <PriceForm id={id} price={(entry.priceRappen / 100).toFixed(2).replace(/\.00$/, "")} />
            <p className="field-hint mt-2">
              Gilt nur für diesen Termin. Die Kundschaft erfährt davon nichts, sprich es mit ihr ab.
            </p>
          </div>
        )}
        <BackLinks day={day} />
      </div>
    </section>
  );
}

function BackLinks({ day }: { day?: string }) {
  const className = "text-fine font-bold text-signal-ink underline underline-offset-4";
  return (
    <p className="flex flex-wrap gap-x-6 gap-y-2 mt-8">
      <Link href={`/team/kalender?ansicht=woche${day ? `&woche=${day}` : ""}`} className={className}>
        Zum Kalender
      </Link>
      <Link href="/team/zahlungen" className={className}>
        Alle offenen Zahlungen
      </Link>
    </p>
  );
}
