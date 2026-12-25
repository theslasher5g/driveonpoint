import type { Metadata } from "next";
import Link from "next/link";
import { and, eq, gt } from "drizzle-orm";
import { SubmitButton } from "@/components/submit-button";
import { TokenPageError } from "@/components/token-page-error";
import { db } from "@/lib/db";
import { bookings, lessonTypes } from "@/lib/db/schema";
import { cancellationIsChargeable } from "@/lib/booking";
import { isLinkToken } from "@/lib/form-input";
import { stillMovable } from "@/lib/self-reschedule";
import { site } from "@/lib/site";
import { formatDayLong, zurichDay, zurichTime } from "@/lib/time";
import { cancelBookingAction } from "./actions";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Termin absagen",
  robots: { index: false, follow: false },
};

type Params = Promise<{ token: string }>;
type Search = Promise<{ fehler?: string | string[] }>;

export default async function AbsagenPage({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: Search;
}) {
  const { token } = await params;
  const { fehler } = await searchParams;
  const booking = isLinkToken(token) ? await upcomingBooking(token) : undefined;

  if (!booking) {
    return (
      <Shell title="Dieser Link führt ins Leere">
        <p className="text-slate max-w-[54ch]">
          Der Termin ist entweder schon vorbei, bereits abgesagt, oder der Link stimmt nicht mehr.
          Ruf uns an, dann klären wir das in einer Minute.
        </p>
        <a href={`tel:${site.contact.phoneHref}`} className="btn btn-primary mt-7">
          {site.contact.phone}
        </a>
      </Shell>
    );
  }

  if (booking.status === "abgesagt") {
    return (
      <Shell title="Der Termin ist bereits abgesagt">
        <p className="text-slate max-w-[54ch]">
          Referenz {booking.reference}. Du musst nichts weiter tun.
        </p>
        <Link href="/buchen" className="btn btn-primary mt-7">
          Neuen Termin buchen
        </Link>
      </Shell>
    );
  }

  const chargeable = cancellationIsChargeable(booking);
  const movable = stillMovable(booking.startsAt);

  return (
    <Shell title="Termin absagen?">
      <TokenPageError code={fehler} />
      <div className="surface bg-paper p-5 md:p-6 max-w-xl">
        <p className="font-bold text-lg">{booking.lessonName ?? "Termin"}</p>
        <p className="nums text-slate mt-1">
          {formatDayLong(zurichDay(booking.startsAt))}, {zurichTime(booking.startsAt)} Uhr
        </p>
        {/* Abgesagt wird der ganze Kurs, nicht nur der erste Tag. */}
        {booking.secondStartsAt && (
          <p className="nums text-slate">
            und {formatDayLong(zurichDay(booking.secondStartsAt))}, {zurichTime(booking.secondStartsAt)} Uhr
          </p>
        )}
        <p className="nums text-fine text-slate mt-3">Referenz {booking.reference}</p>
      </div>

      {chargeable && (
        <p className="notice notice-warn max-w-xl mt-6">
          Bis zum Termin sind es weniger als 24 Stunden. Eine Absage jetzt wird verrechnet.
        </p>
      )}

      {!chargeable && !movable && booking.movedBy === "fahrschule" && (
        <p className="notice notice-quiet max-w-xl mt-6">
          Wir haben diesen Termin verschoben. Passt dir die neue Zeit nicht, ist die Absage
          kostenlos, auch so kurz vorher.
        </p>
      )}

      {movable && booking.status === "bestaetigt" && (
        <p className="text-slate max-w-xl mt-6">
          Passt nur die Zeit nicht? Du kannst den Termin auch{" "}
          <Link href={`/verschieben/${token}`} className="font-semibold text-signal-ink underline underline-offset-4">
            kostenlos verschieben
          </Link>
          .
        </p>
      )}

      <form action={cancelBookingAction} className="mt-7 flex flex-wrap gap-3">
        <input type="hidden" name="token" value={token} />
        <SubmitButton pendingLabel="Wird abgesagt …">Ja, Termin absagen</SubmitButton>
        <Link href="/" className="btn btn-outline">
          Nein, Termin behalten
        </Link>
      </form>
    </Shell>
  );
}

async function upcomingBooking(token: string) {
  const [booking] = await db
    .select({
      id: bookings.id,
      reference: bookings.reference,
      startsAt: bookings.startsAt,
      secondStartsAt: bookings.secondStartsAt,
      movedBy: bookings.movedBy,
      status: bookings.status,
      lessonName: lessonTypes.name,
      durationMinutes: lessonTypes.durationMinutes,
    })
    .from(bookings)
    .leftJoin(lessonTypes, eq(lessonTypes.id, bookings.lessonTypeId))
    .where(and(eq(bookings.cancelToken, token), gt(bookings.startsAt, new Date())))
    .limit(1);
  return booking;
}

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="shell pt-24 pb-14 md:pt-32 md:pb-20">
      <div className="lane">
        <h1 className="text-title max-w-[18ch]">{title}</h1>
        <div className="mt-7">{children}</div>
      </div>
    </section>
  );
}
