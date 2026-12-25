import { NextResponse, type NextRequest } from "next/server";
import { ipFromHeaders, networkKey } from "./lib/ip";

/**
 * Grobe Bremse gegen Dauerabrufe: höchstens so viele Anfragen pro Minute und
 * Anschluss. Jede Seite wird pro Anfrage gerendert und rechnet freie Termine
 * aus; eine einzelne Verbindung könnte die Anwendung sonst mit Dauerabrufen
 * auslasten. Statische Dateien zählen nicht (siehe matcher).
 *
 * 600 statt weniger: eine Seitennavigation im Team-Bereich löst gut ein
 * Dutzend Anfragen aus, weil der Browser die Menü-Links vorlädt. Next.js
 * entfernt die Kopfzeilen dafür, bevor die Middleware die Anfrage sieht;
 * das Vorladen lässt sich hier also nicht sauber vom Rest trennen und
 * zählt mit. Bei 300 stiess schnelles Klicken durch die Menüs ans Limit und
 * bekam statt der Seite eine unverständliche Fehlermeldung.
 *
 * Bilder und der Bildverkleinerer (/_next/image) zählen mit: ein falscher
 * Pfad darunter rendert die 404-Seite, eine neue Grösse rechnet mehrere
 * hundert Millisekunden. Nur die gebauten Dateien unter /_next/static und
 * die paar festen Dateien im matcher bleiben aussen vor.
 *
 * Einzige Ausnahme sind Aufrufe vom Server selbst: Lebenszeichen, Cron und
 * die Originalbilder, die der Bildverkleinerer intern nachlädt. Sie laufen
 * nicht über Caddy; Next trägt dafür die private Adresse der Gegenstelle ein.
 * Unter einem gemeinsamen Zähler könnte jemand den Bildverkleinerer mit
 * falschen Pfaden beschäftigen, bis Bilder oder das Lebenszeichen 429
 * bekommen — und die Serverüberwachung die Anwendung neu startet.
 *
 * Im Speicher des Prozesses statt in der Datenbank: es geht um Tempo, nicht
 * um Genauigkeit, und die Anwendung läuft als ein einzelner Prozess. Die
 * genauen Limits für Buchen, Anmelden & Co. bleiben in lib/rate-limit.
 */
const LIMIT_PER_MINUTE = 600;
/**
 * Zusätzliche, engere Grenze für die Seiten, die freie Termine ausrechnen
 * (60 bis 110 ms Rechenzeit pro Aufruf, ein Mehrfaches der übrigen).
 * Mit 600 davon pro Minute belegte ein einzelner Anschluss einen ganzen
 * Prozessorkern — auf dem kleinen Server die Hälfte von allem.
 *
 * 180 statt weniger: eine Schule oder ein Mobilfunknetz teilt sich eine
 * Adresse. Jede Seite lädt die Links auf Startseite und Buchung vor, das
 * sind mit dem Aufruf selbst rund zwei Treffer pro Seite. Eine Klasse, die
 * gemeinsam bucht, hat so Platz für 90 Seitenaufrufe pro Minute.
 */
const LIMIT_EXPENSIVE_PER_MINUTE = 180;
const EXPENSIVE_PATHS = new Set(["/", "/buchen"]);
/** Vom Server selbst aufgerufen, siehe oben — nur von privaten Adressen. */
const INTERNAL_PATHS = /^\/(api\/health$|api\/cron\/|images\/)/;
const PRIVATE_ADDRESS = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd])/i;
const WINDOW_MS = 60_000;
/** Obergrenze der Liste; darüber fliegt der älteste Eintrag. */
const MAX_TRACKED = 20_000;
/** In Reihenfolge des Fensterbeginns: vorne steht immer der älteste. */
const windows = new Map<string, { start: number; count: number; expensive: number }>();

function overLimit(request: NextRequest): boolean {
  const now = Date.now();
  const hops = Number(process.env.TRUST_PROXY_HOPS) || 1;
  const ip = ipFromHeaders(request.headers.get("x-forwarded-for"), null, hops);
  const path = request.nextUrl.pathname;
  if ((!ip || PRIVATE_ADDRESS.test(ip)) && INTERNAL_PATHS.test(path)) return false;
  const key = ip ? networkKey(ip) : "direkt";
  const expensive = EXPENSIVE_PATHS.has(path) ? 1 : 0;

  const current = windows.get(key);
  if (current && now - current.start <= WINDOW_MS) {
    current.count += 1;
    current.expensive += expensive;
    // Die engere Grenze sperrt nur die teuren Seiten, nicht den Rest.
    return (
      current.count > LIMIT_PER_MINUTE ||
      (expensive === 1 && current.expensive > LIMIT_EXPENSIVE_PER_MINUTE)
    );
  }
  // Neues Fenster ans Ende, damit die Reihenfolge stimmt. Abgelaufene
  // Einträge vorne wegräumen; ist die Liste trotzdem voll, den ältesten —
  // beides ohne die ganze Liste zu durchlaufen.
  windows.delete(key);
  for (const [oldest, value] of windows) {
    if (now - value.start <= WINDOW_MS && windows.size < MAX_TRACKED) break;
    windows.delete(oldest);
  }
  windows.set(key, { start: now, count: 1, expensive });
  return false;
}

/**
 * Setzt die Inhaltsrichtlinie und die Sicherheits-Kopfzeilen.
 *
 * Kernstück gegen XSS ist `script-src` mit Einmalkennung: eingeschleustes
 * Markup bringt keine gültige Kennung mit und wird vom Browser nicht
 * ausgeführt — selbst dann, wenn irgendwo eine Maskierung fehlt.
 *
 * Preis dafür: jede Seite muss pro Anfrage gerendert werden. Die Kennung
 * wechselt mit jeder Anfrage, eine beim Bauen vorgerenderte Seite trüge eine
 * veraltete — der Browser würde dann sämtliche Skripte der Seite blockieren.
 * Deshalb trägt jede Seite unter src/app ein `export const dynamic =
 * "force-dynamic"`. Im Layout allein wirkt das nicht. Kommt eine neue Seite
 * dazu, gehört die Zeile hinein, sonst bleibt sie im Browser tot.
 */
export function middleware(request: NextRequest) {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const dev = process.env.NODE_ENV !== "production";

  if (!dev && overLimit(request)) {
    return new NextResponse("Zu viele Anfragen. Bitte warte einen Moment.", {
      status: 429,
      headers: { "Retry-After": "60", "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const csp = [
    "default-src 'self'",
    // 'strict-dynamic' lässt von uns geladene Skripte weitere nachladen und
    // entwertet gleichzeitig jede Pfad-Erlaubnis, die jemand später einträgt.
    // 'unsafe-inline' und https: sind nur Rückfall für sehr alte Browser:
    // wer Kennungen versteht, ignoriert 'unsafe-inline', und wer
    // 'strict-dynamic' versteht, ignoriert 'self' und https:.
    ["script-src 'self'", `'nonce-${nonce}'`, "'strict-dynamic' 'unsafe-inline' https:", dev ? "'unsafe-eval'" : ""]
      .filter(Boolean)
      .join(" "),
    // Trusted Types: Zeichenketten dürfen nicht mehr direkt in gefährliche
    // DOM-Stellen (innerHTML, script.src …) — nur noch über eine Richtlinie.
    // Schliesst DOM-basiertes XSS aus, auch in Code von Drittpaketen.
    ...(dev ? [] : ["require-trusted-types-for 'script'"]),
    // Next fügt Stile zur Laufzeit ein; eine Kennung ist dafür nicht
    // vorgesehen. Stile allein führen keinen Code aus.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "manifest-src 'self'",
    ...(dev ? [] : ["upgrade-insecure-requests"]),
  ]
    .filter(Boolean)
    .join("; ");

  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  // Next liest die Kennung für seine eigenen Startskripte aus dieser
  // Kopfzeile der Anfrage. Fehlt sie hier, blockiert der Browser die
  // gesamte Anwendung.
  headers.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers } });

  response.headers.set("Content-Security-Policy", csp);
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set("X-DNS-Prefetch-Control", "off");
  response.headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=()",
  );
  response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
  response.headers.set("Cross-Origin-Resource-Policy", "same-origin");

  if (!dev) {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=63072000; includeSubDomains; preload",
    );
  }

  return response;
}

export const config = {
  matcher: [
    // Gebaute Skripte, Stile und Schriften brauchen die Kopfzeilen nicht und
    // würden sonst bei jeder Datei durch die Middleware laufen.
    // Vorabladen läuft bewusst auch hindurch: die Kopfzeilen dafür kann
    // jeder selbst setzen, und die Seite wird trotzdem gerendert — sonst
    // liesse sich die Bremse oben damit umgehen.
    // Die einzelnen Dateien enden mit "$": als blosser Anfang geschrieben
    // liesse /robots.txt-irgendwas die Bremse und die Kopfzeilen aus.
    "/((?!_next/static/|(?:favicon\\.ico|icon\\.svg|icon\\.png|apple-icon\\.png|robots\\.txt|sitemap\\.xml)$).*)",
  ],
};
