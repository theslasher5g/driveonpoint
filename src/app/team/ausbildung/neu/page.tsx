import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { asc, eq } from "drizzle-orm";
import { requirePermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { db } from "@/lib/db";
import { staff } from "@/lib/db/schema";
import { bookingForCard, findStudent, similarStudents } from "@/lib/students";
import { linkBookingAction } from "../actions";
import { DetailsForm } from "../card-forms";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Neue Ausbildungskarte" };

/**
 * Ziel der Links an einem Termin ("?termin=…"): führt zur Karte dieser
 * Person, oder bietet an, sie anzulegen.
 */
export default async function NeueKartePage({ searchParams }: { searchParams: Promise<{ termin?: string }> }) {
  const user = await requirePermission("kalender.ansehen");
  const { termin } = await searchParams;
  const booking = termin ? await bookingForCard(user, termin) : null;
  if (booking?.studentId) redirect(`/team/ausbildung/${booking.studentId}`);

  const existing = booking?.name ? await findStudent(booking) : null;
  if (existing) redirect(`/team/ausbildung/${existing}`);

  if (termin && !booking?.name) {
    return (
      <section className="shell py-10 md:py-14">
        <div className="lane max-w-2xl">
          <p className="notice notice-error">
            {booking
              ? "Die Angaben zu diesem Termin sind schon gelöscht. Lege die Karte von Hand an und trage die Lektion nach."
              : "Zu diesem Termin gibt es keine Ausbildungskarte, oder er gehört nicht dir."}
          </p>
          <BackLink />
        </div>
      </section>
    );
  }

  const similar = booking ? await similarStudents(user, booking) : [];
  const team = can(user.role, "verfuegbarkeit.alle")
    ? await db
        .select({ id: staff.id, name: staff.name })
        .from(staff)
        .where(eq(staff.active, true))
        .orderBy(asc(staff.name))
    : [];

  return (
    <section className="shell py-10 md:py-14">
      <div className="lane max-w-2xl">
        <h1 className="text-title">Neue Ausbildungskarte</h1>
        <p className="text-slate mt-2 max-w-[60ch]">
          Fahrstunden, die unter diesem Namen und dieser Nummer oder Mailadresse gebucht sind, kommen von selbst auf
          die Karte.
        </p>

        {booking && similar.length > 0 && (
          <div className="notice notice-warn mt-8">
            <p>Gehört {booking.name} zu einer dieser Karten?</p>
            <ul className="mt-3 grid gap-2.5 font-normal">
              {similar.map((student) => (
                <li key={student.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <span>
                    <span className="font-semibold">{student.name}</span>{" "}
                    <span className="nums text-fine text-slate">{student.phone}</span>
                  </span>
                  <form action={linkBookingAction}>
                    <input type="hidden" name="termin" value={booking.id} />
                    <input type="hidden" name="karte" value={student.id} />
                    <button type="submit" className="btn btn-outline py-2 px-3.5 text-fine">
                      Auf diese Karte
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="surface bg-paper p-5 md:p-6 mt-8">
          <DetailsForm
            bookingId={booking?.id}
            details={{
              name: booking?.name ?? "",
              phone: booking?.phone ?? null,
              email: booking?.email ?? null,
              staffId: booking ? booking.staffId : user.id,
            }}
            team={team}
          />
        </div>
        <BackLink />
      </div>
    </section>
  );
}

function BackLink() {
  return (
    <Link
      href="/team/ausbildung"
      className="inline-block text-fine font-bold text-signal-ink underline underline-offset-4 mt-8"
    >
      Alle Ausbildungskarten
    </Link>
  );
}
