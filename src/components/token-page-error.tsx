import { site } from "@/lib/site";

const MESSAGES: Record<string, string> = {
  "zu-viele-anfragen":
    "Das hat nicht geklappt: Von dieser Verbindung kamen zu viele Anfragen. Es ist nichts geändert. Versuch es in einer Stunde noch einmal oder ruf uns an:",
  technisch:
    "Das hat gerade nicht geklappt, der Fehler liegt bei uns. Es ist nichts geändert. Versuch es in ein paar Minuten noch einmal oder ruf uns an:",
};

/**
 * Meldung auf den Seiten hinter einem Link aus der Mail (bestätigen,
 * absagen, austragen), wenn die Aktion nicht durchging. `code` kommt aus der
 * Adresse, deshalb nur bekannte Kürzel und nie der Wert selbst.
 */
export function TokenPageError({ code }: { code?: string | string[] }) {
  const message = typeof code === "string" && Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : null;
  if (!message) return null;
  return (
    <p role="alert" className="notice notice-error max-w-xl mb-6">
      {message}{" "}
      <a href={`tel:${site.contact.phoneHref}`} className="nums underline underline-offset-4 whitespace-nowrap">
        {site.contact.phone}
      </a>
    </p>
  );
}
