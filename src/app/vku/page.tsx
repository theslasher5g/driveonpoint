import type { Metadata } from "next";
import Link from "next/link";
import { OfferBookingCard } from "@/components/offer-booking-card";
import { PageHeader, Section } from "@/components/page-header";
import { PriceTable } from "@/components/price-table";
import { site } from "@/lib/site";

export const dynamic = "force-dynamic";

const offer = site.offers.vku;

export const metadata: Metadata = {
  title: `Verkehrskundeunterricht (VKU) in ${site.contact.city}`,
  description: `${offer.lead} Kursort ${site.contact.city}.`,
  alternates: { canonical: "/vku" },
};

/** Die vier Blöcke nach dem Lehrplan des Bundes (VKUV, Anhang). */
const BLOCKS = [
  [
    "Fahrberechtigung und Fahrzeug",
    "Wie die Ausbildung abläuft, welche Verantwortung du am Steuer trägst und woran du ein betriebssicheres Fahrzeug erkennst.",
  ],
  [
    "Verantwortung",
    "Richtig sehen, aufmerksam bleiben, Ablenkung, Alkohol und Medikamente. Dazu, was Assistenzsysteme können und was nicht.",
  ],
  [
    "Rücksichtnahme",
    "Wie sich Kinder, Velofahrende, Motorräder und Lastwagen verhalten und wie du ihre Absichten früh erkennst.",
  ],
  [
    "Strasse und defensive Fahrweise",
    "Tempo und Bremsweg, verschiedene Strassen und Wetterlagen. Zum Schluss legst du deine eigenen Strategien fest.",
  ],
];

/** Übergang zur neuen Regelung ab 1. Januar 2027 (VZV Art. 13 und 151q). */
const TRANSITION = [
  [
    "Du hast noch kein Gesuch gestellt",
    "Du besuchst zuerst den VKU und meldest dich danach zur Theorieprüfung an.",
  ],
  [
    "Dein Gesuch ist bis Ende 2026 eingegangen",
    "In Basel-Stadt darfst du die Theorieprüfung noch ohne VKU machen. Den VKU brauchst du spätestens vor der praktischen Prüfung. Wohnst du in Baselland, frag kurz beim Strassenverkehrsamt nach.",
  ],
  [
    "Du hast die Theorie schon bestanden",
    "Den VKU weist du bei der Anmeldung zur praktischen Prüfung nach.",
  ],
];

export default function VkuPage() {
  return (
    <>
      <PageHeader
        title={`Verkehrskundeunterricht in ${site.contact.city}`}
        lead={offer.lead}
        aside={<OfferBookingCard slug="vku" />}
      />

      <Section title="Vier Tage, vier Blöcke" tone="paper">
        <ol className="timeline max-w-3xl">
          {BLOCKS.map(([title, body], index) => (
            <li key={title}>
              <span className="timeline-mark nums text-base md:text-lg" aria-hidden="true">
                {index + 1}
              </span>
              <div>
                <h3 className="text-lg">{title}</h3>
                <p className="text-slate mt-1.5 max-w-[58ch]">{body}</p>
              </div>
            </li>
          ))}
        </ol>
        <p className="text-fine text-slate mt-6 max-w-[58ch]">
          Jeder Block dauert zwei Stunden inklusive Pause, pro Tag findet einer statt. Mit Block 1
          fängst du an. Verpasst du einen anderen, holst du ihn in einem späteren Kurs nach. Die
          Bescheinigung bekommst du, wenn du alle vier besucht hast.
        </p>
      </Section>

      <Section title="Neu ab 2027: VKU vor der Theorie">
        <p className="text-slate max-w-[58ch]">
          Früher kam der VKU erst nach der Theorieprüfung. Welche Regel für dich gilt, hängt davon ab,
          wie weit du bist.
        </p>
        <ul className="mt-6 grid gap-x-8 gap-y-5 sm:grid-cols-3 max-w-4xl">
          {TRANSITION.map(([title, body]) => (
            <li key={title}>
              <h3 className="text-base">{title}</h3>
              <p className="text-slate mt-1">{body}</p>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Gut zu wissen" tone="paper">
        <ul className="grid gap-x-8 gap-y-5 sm:grid-cols-2 max-w-3xl">
          {[
            ["Lernfahrausweis nötig?", "Nein. Du kannst den VKU ab sechs Monate vor dem Mindestalter für den Ausweis besuchen."],
            ["Wie lange gültig?", "Die Bescheinigung verfällt nicht. Du kannst dir mit der Prüfung also Zeit lassen."],
            ["Wie gross sind die Gruppen?", "Höchstens zwölf Personen, damit Fragen auch wirklich drankommen."],
            ["Was mitbringen?", "Nur den Ausweis. Kursunterlagen bekommst du am ersten Kurstag."],
          ].map(([q, a]) => (
            <li key={q}>
              <h3 className="text-base">{q}</h3>
              <p className="text-slate mt-1">{a}</p>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Preis">
        <div className="max-w-2xl">
          <PriceTable onlySlug="vku" />
          <p className="text-fine text-slate mt-5">
            Der Betrag gilt für alle vier Kurstage inklusive Unterlagen und wird vor Kursbeginn
            bezahlt.
          </p>
          <Link href="/buchen?angebot=vku" className="btn btn-primary mt-7">
            Zu den Kursdaten
          </Link>
        </div>
      </Section>
    </>
  );
}
