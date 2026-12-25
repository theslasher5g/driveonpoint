"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { startTransition, useEffect } from "react";
import { site } from "@/lib/site";

/**
 * Wenn beim Aufbau einer Seite etwas schiefgeht (meist: Datenbank kurz weg).
 * Ohne diese Datei zeigte Next seine englische Standardmeldung.
 */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter();

  useEffect(() => {
    console.error("Seite konnte nicht angezeigt werden:", error.digest ?? error.message);
  }, [error]);

  // reset() allein zeigt nur wieder den gemerkten Fehler: die Seite muss neu
  // vom Server kommen.
  function retry() {
    startTransition(() => {
      router.refresh();
      reset();
    });
  }

  return (
    <section className="shell pt-24 pb-14 md:pt-32 md:pb-20">
      <div className="lane">
        <h1 className="text-title max-w-[18ch]">Da ist etwas schiefgelaufen.</h1>
        <p className="text-lead text-slate mt-6 max-w-[50ch]">
          Der Fehler liegt bei uns, nicht bei dir. Meistens hilft es, die Seite gleich noch einmal
          zu laden. Klappt es nicht, ruf uns an.
        </p>
        <div className="flex flex-wrap gap-3 mt-9">
          <button type="button" onClick={retry} className="btn btn-primary">
            Noch einmal versuchen
          </button>
          <a href={`tel:${site.contact.phoneHref}`} className="btn btn-outline nums">
            {site.contact.phone}
          </a>
          <Link href="/" className="btn btn-outline">
            Zur Startseite
          </Link>
        </div>
      </div>
    </section>
  );
}
