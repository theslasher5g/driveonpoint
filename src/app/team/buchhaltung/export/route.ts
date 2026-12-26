import { accountingReport, type JournalRow } from "@/lib/accounting";
import { can } from "@/lib/auth/permissions";
import { currentUser } from "@/lib/auth/session";
import { formatPrice } from "@/lib/time";

export const dynamic = "force-dynamic";

/**
 * Journal als CSV, für die Steuererklärung oder das Treuhandbüro.
 *
 * Semikolon als Trennzeichen und eine Byte-Reihenfolge-Marke am Anfang:
 * Excel öffnet die Datei sonst als eine einzige Spalte und zeigt Umlaute
 * falsch an.
 */
function csvCell(value: string | number): string {
  let text = String(value);
  // Angebots-, Personen- und Aktionsnamen sind frei eingegeben. Beginnt einer
  // mit =, +, - oder @, führt Excel ihn beim Öffnen als Formel aus — ein
  // vorangestelltes Hochkomma macht daraus wieder Text.
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[";\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows: JournalRow[], heading: string): string[] {
  return [
    heading,
    ...rows.map((row) =>
      [
        row.day,
        row.time,
        row.reference,
        row.lessonName,
        row.staffName,
        formatPrice(row.amountRappen),
        row.promotionLabel ?? "",
        row.paidDay ?? "",
        row.paymentMethod ?? "",
        ...(row.reason ? [row.reason] : []),
      ]
        .map(csvCell)
        .join(";"),
    ),
  ];
}

export async function GET(request: Request) {
  const user = await currentUser();
  if (!user || user.mustChangePassword || !can(user.role, "buchhaltung.ansehen")) {
    return new Response("Nicht berechtigt", { status: 403 });
  }

  const params = new URL(request.url).searchParams;
  const year = Number(params.get("jahr"));
  const monthRaw = params.get("monat");
  const month = monthRaw ? Number(monthRaw) : undefined;

  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    return new Response("Ungültiges Jahr", { status: 400 });
  }
  if (month !== undefined && (!Number.isInteger(month) || month < 1 || month > 12)) {
    return new Response("Ungültiger Monat", { status: 400 });
  }

  const report = await accountingReport(year, month);
  const label = month ? `${year}-${String(month).padStart(2, "0")}` : String(year);

  const lines = [
    `# DriveOnPoint — Leistungsjournal ${label}`,
    "# Erbrachte, nicht abgesagte Termine. Ohne Angaben zur Kundschaft.",
    "",
    ...toCsv(report.rows, "Datum;Zeit;Referenz;Angebot;Fahrlehrerin;Betrag CHF;Aktion;Bezahlt erfasst am;Zahlungsart"),
    "",
    `Summe;;;;;${formatPrice(report.totalRappen)};;;`,
  ];

  if (report.chargeable.length > 0) {
    lines.push(
      "",
      "# Absagen der Kundschaft innert 24 Stunden vor Beginn und nicht erschienen —",
      "# laut AGB verrechenbar, oben nicht mitgezählt. Absagen durch die",
      "# Fahrschule und Absagen nach einer Verschiebung durch die Fahrschule",
      "# stehen hier nicht, erlassene Beträge ebenso wenig.",
      ...toCsv(report.chargeable, "Datum;Zeit;Referenz;Angebot;Fahrlehrerin;Betrag CHF;Aktion;Bezahlt erfasst am;Zahlungsart;Grund"),
      `Summe verrechenbare Ausfälle;;;;;${formatPrice(report.chargeableRappen)};;;;`,
    );
  }

  // ﻿ ist die Byte-Reihenfolge-Marke, \r\n das Zeilenende, mit dem
  // Tabellenprogramme unter Windows zuverlässig umgehen.
  const body = `﻿${lines.join("\r\n")}\r\n`;

  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="driveonpoint-journal-${label}.csv"`,
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
