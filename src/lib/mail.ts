import "server-only";
import nodemailer, { type Transporter } from "nodemailer";
import { markError, markOk } from "./checks";
import { env } from "./env";
import { site } from "./site";

const globalForMail = globalThis as unknown as { __dopMail?: Transporter };

function transport(): Transporter {
  if (globalForMail.__dopMail) return globalForMail.__dopMail;

  const created = nodemailer.createTransport({
    host: env.smtp.host,
    port: env.smtp.port,
    secure: env.smtp.secure,
    auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.pass } : undefined,
    // Der mitgelieferte Postfix-Container spricht STARTTLS mit eigenem
    // Zertifikat. Bei einem externen Anbieter über das Internet gehört hier
    // zwingend die Prüfung aktiviert.
    tls: { rejectUnauthorized: env.smtp.host !== "mail" },
    // Mit Zugangsdaten nie unverschlüsselt weiterreden: ohne diese Zeile
    // liesse sich STARTTLS unterwegs herausfiltern.
    requireTLS: !env.smtp.secure && Boolean(env.smtp.user),
    pool: true,
    maxConnections: 3,
    // Vorgabe wären bis zu zwei Minuten: so lange stünde sonst die Kundschaft
    // nach dem Absenden vor einem drehenden Knopf, wenn der Mailserver hängt.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });

  globalForMail.__dopMail = created;
  return created;
}

/** Maskiert alles, was im HTML-Teil als Markup gelesen werden könnte. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export type Mail = {
  to: string;
  subject: string;
  text: string;
  html: string;
  attachments?: { filename: string; content: string; contentType: string }[];
};

/**
 * Der Mailserver nimmt genau diese Empfängeradresse nicht an (Tippfehler,
 * Postfach gibt es nicht). Der Versand als Ganzes funktioniert dann.
 */
export function isRecipientRejected(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const detail = error as Error & { code?: string; responseCode?: number; command?: string };
  return (
    detail.code === "EENVELOPE" &&
    /^RCPT TO/i.test(detail.command ?? "") &&
    [550, 551, 553].includes(detail.responseCode ?? 0)
  );
}

export async function sendMail(mail: Mail): Promise<void> {
  // Zeilenumbrüche in Kopfzeilen erlauben das Anhängen weiterer Empfänger.
  const to = mail.to.replace(/[\r\n]/g, "").trim();
  const subject = mail.subject.replace(/[\r\n]/g, " ").trim();

  try {
    await deliver(mail, to, subject);
  } catch (error) {
    // Festhalten, damit ein gestörter Mailversand in der Team-Übersicht
    // auffällt (monitoring.ts). Der Aufrufer entscheidet weiter selbst,
    // wie schlimm der Fehler für ihn ist.
    // Eine einzelne abgelehnte Adresse ist keine Störung: sonst löste jeder
    // Tippfehler im Buchungsformular einen Fehlalarm aus.
    if (!isRecipientRejected(error)) await markError("mail", error);
    throw error;
  }
  await markOk("mail");
}

async function deliver(mail: Mail, to: string, subject: string): Promise<void> {
  await transport().sendMail({
    from: env.mailFrom,
    replyTo: env.mailReplyTo,
    to,
    subject,
    text: mail.text,
    html: mail.html,
    attachments: mail.attachments,
    headers: {
      // Hält automatische Abwesenheitsantworten fern, ohne wie Massenmail
      // auszusehen — "Precedence: bulk" ohne List-Unsubscribe ist bei
      // strengen Spamfiltern (z. B. Protons rspamd) ein Minuspunkt, gerade
      // bei einer noch jungen Absenderdomain ohne Versandreputation.
      "Auto-Submitted": "auto-generated",
    },
  });
}

/** Rahmen für alle Mails. Tabellenlayout, weil Mailprogramme wenig können. */
export function mailLayout(heading: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escapeHtml(heading)}</title></head>
<body style="margin:0;padding:24px;background:#F5F5F1;font-family:Helvetica,Arial,sans-serif;color:#000103;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#FFFFFA;">
<tr><td style="background:#FF312E;padding:22px 26px;">
<span style="color:#000103;font-size:18px;font-weight:700;letter-spacing:-0.01em;">${escapeHtml(site.name)}</span>
</td></tr>
<tr><td style="padding:26px;">
<h1 style="margin:0 0 16px;font-size:21px;line-height:1.25;font-weight:700;">${escapeHtml(heading)}</h1>
${bodyHtml}
</td></tr>
<tr><td style="padding:18px 26px;border-top:1px solid #D6D6D2;font-size:12px;line-height:1.6;color:#515052;">
Diese Nachricht wurde automatisch versendet. Antworten kommen direkt bei uns an.
</td></tr>
</table></body></html>`;
}
