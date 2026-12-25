"use client";

import { site } from "@/lib/site";

/**
 * Letzter Auffang, wenn sogar das Grundgerüst (layout.tsx) scheitert. Es
 * steht dann weder Stylesheet noch Kopfzeile zur Verfügung, deshalb alles
 * hier und mit Stilen direkt am Element — die Inhaltsrichtlinie erlaubt das.
 */
export default function GlobalError() {
  const button = {
    display: "inline-block",
    padding: "0.9rem 1.5rem",
    border: "2px solid #ff312e",
    borderRadius: "14px",
    font: "inherit",
    fontWeight: 700,
    color: "#1c1a19",
    textDecoration: "none",
    cursor: "pointer",
  } as const;

  return (
    <html lang="de-CH">
      <head>
        <title>{`Störung — ${site.name}`}</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </head>
      <body style={{ margin: 0, background: "#f4f3f1", color: "#1c1a19", fontFamily: "Helvetica, Arial, sans-serif", lineHeight: 1.55 }}>
        <main style={{ maxWidth: "38rem", margin: "0 auto", padding: "4rem 1.25rem" }}>
          <p style={{ margin: "0 0 2rem", fontWeight: 700 }}>{site.name}</p>
          <h1 style={{ margin: 0, fontSize: "1.9rem", lineHeight: 1.1 }}>Da ist etwas schiefgelaufen.</h1>
          <p style={{ margin: "1.25rem 0 2rem" }}>
            Der Fehler liegt bei uns, nicht bei dir. Lade die Seite gleich noch einmal. Klappt es
            nicht, ruf uns an.
          </p>
          <p style={{ display: "flex", flexWrap: "wrap", gap: "0.75rem", margin: 0 }}>
            <button type="button" onClick={() => window.location.reload()} style={{ ...button, background: "#ff312e" }}>
              Noch einmal versuchen
            </button>
            <a href={`tel:${site.contact.phoneHref}`} style={button}>
              {site.contact.phone}
            </a>
          </p>
        </main>
      </body>
    </html>
  );
}
