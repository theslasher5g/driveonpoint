import type { Metadata } from "next";
import { requirePermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import { SEARCH_LIMIT } from "@/lib/customer-search";
import { env } from "@/lib/env";
import { SearchForm } from "./search-form";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Kundensuche" };

export default async function SuchePage() {
  const user = await requirePermission("kalender.ansehen");
  return (
    <section className="shell py-10 md:py-14">
      <div className="lane max-w-4xl">
        <h1 className="text-title">Kundensuche</h1>
        <p className="text-slate mt-2 max-w-[58ch]">
          {can(user.role, "verfuegbarkeit.alle")
            ? "Durchsucht alle Termine und Wartelisten"
            : "Durchsucht deine Termine"}
          , bis {env.retentionDays} Tage zurück. Danach sind die Angaben gelöscht.
        </p>
        <SearchForm limit={SEARCH_LIMIT} retentionDays={env.retentionDays} />
      </div>
    </section>
  );
}
