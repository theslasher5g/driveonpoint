"use server";

import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { record } from "@/lib/audit";
import { burnPasswordTime, createSession, verifyPassword } from "@/lib/auth/session";
import { startMfaChallenge } from "@/lib/auth/mfa-session";
import { isTrustedBrowser, trustThisBrowser } from "@/lib/auth/trusted-browser";
import { db } from "@/lib/db";
import { staff } from "@/lib/db/schema";
import { blockIp, blockedUntil, clearBucket, consume, refund } from "@/lib/rate-limit";
import { clientIp } from "@/lib/request";

export type LoginState = {
  error?: string;
  /** Eingetippte Adresse, damit sie nach einem Fehler stehen bleibt. */
  email?: string;
};

const schema = z.object({
  email: z.string().trim().toLowerCase().email().max(180),
  passwort: z.string().min(1).max(200),
});

/**
 * Zwei Zähler, beide werden VOR der Passwortprüfung beansprucht und nach
 * einer gelungenen Anmeldung geleert. Nachträglich gezählt kämen hunderte
 * gleichzeitige Versuche durch, bevor der erste Fehlversuch eingetragen ist.
 *
 * Je Verbindung: nach acht Fehlversuchen wird die Adresse gesperrt.
 *
 * Je Konto: fängt den über viele Adressen verteilten Angriff ab. Dieser
 * Zähler sperrt nie eine Verbindung — er lässt sich von aussen füllen, und
 * die Sperre träfe dann die rechtmässige Person beim ersten Tippfehler. Ist
 * er voll, heisst es für unbekannte Browser warten, bekannte (Cookie von
 * einer früheren Anmeldung) kommen weiter hinein.
 *
 * Was bleibt: solange ein Angriff läuft, kann sich niemand in einem neuen
 * Browser anmelden, auch die rechtmässige Person nicht. Das ist gewollt. Wer
 * hier jede frische Verbindung ein paar Mal raten liesse, liesse auch ein
 * Botnetz so oft raten. Hört der Angriff auf, ist nach spätestens einer
 * Viertelstunde alles wieder offen; laufende Sitzungen stört er nie.
 */
const IP_FAILURES_BEFORE_BLOCK = 8;
const ACCOUNT_FAILURES_BEFORE_PAUSE = 10;
const WINDOW_SECONDS = 900;
const DAY_SECONDS = 86_400;
const NO_ACCOUNT = "00000000-0000-0000-0000-000000000000";

export async function loginAction(
  _previous: LoginState,
  formData: FormData,
): Promise<LoginState> {
  const ip = await clientIp();
  const typed = String(formData.get("email") ?? "").slice(0, 180);

  const until = await blockedUntil(ip, "anmeldung");
  if (until) {
    const minutes = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60_000));
    return { error: `Zu viele Fehlversuche. Erneut möglich in ${minutes} Minuten.`, email: typed };
  }

  const fromIp = await consume(`login-ip:${ip}`, IP_FAILURES_BEFORE_BLOCK, WINDOW_SECONDS);
  if (!fromIp.ok) {
    return { error: "Zu viele Fehlversuche. Bitte in einer Viertelstunde erneut.", email: typed };
  }

  const parsed = schema.safeParse({
    email: formData.get("email"),
    passwort: formData.get("passwort"),
  });

  // Eine einheitliche Meldung für alle Fehlerfälle: sie darf nicht verraten,
  // ob es das Konto gibt, ob es gesperrt ist oder nur das Passwort falsch war.
  const generic = { error: "Mailadresse oder Passwort stimmt nicht.", email: typed };

  if (!parsed.success) {
    await registerIpFailure(ip, fromIp.used);
    return generic;
  }

  const { email, passwort } = parsed.data;

  const [account] = await db
    .select({
      id: staff.id,
      passwordHash: staff.passwordHash,
      active: staff.active,
      mustChangePassword: staff.mustChangePassword,
      totpEnabled: staff.totpEnabled,
      name: staff.name,
    })
    .from(staff)
    .where(eq(staff.email, email))
    .limit(1);

  // Gezählt wird die eingetippte Adresse, ob es dazu ein Konto gibt oder
  // nicht — auch die Meldung zum Warten verrät also nichts.
  const forAccount = await consume(
    `login-konto:${email}`,
    ACCOUNT_FAILURES_BEFORE_PAUSE,
    WINDOW_SECONDS,
  );
  if (!forAccount.ok) {
    // Eigener Zähler je Konto: auch mit einem entwendeten Browser-Cookie
    // lässt sich nicht unbegrenzt raten.
    const known =
      (await isTrustedBrowser(account?.id ?? NO_ACCOUNT)) &&
      (await consume(`login-browser:${email}`, ACCOUNT_FAILURES_BEFORE_PAUSE, WINDOW_SECONDS)).ok;
    if (!known) {
      // Hier wurde nichts geprüft; wer nur wartet und es wieder versucht,
      // soll dafür nicht seine Verbindung gesperrt bekommen.
      await refund(`login-ip:${ip}`);
      return {
        error:
          "Für diese Mailadresse gab es zu viele Fehlversuche. Bitte warte ein paar Minuten und versuche es dann erneut.",
        email: typed,
      };
    }
  }

  let correct = false;
  if (account?.active) {
    correct = await verifyPassword(account.passwordHash, passwort);
  } else {
    // Gleicher Rechenaufwand wie bei einem echten Konto, damit sich aus der
    // Antwortzeit nicht ablesen lässt, ob die Adresse existiert.
    await burnPasswordTime();
  }

  if (!account || !correct) {
    await registerIpFailure(ip, fromIp.used);
    if (forAccount.ok && forAccount.used === ACCOUNT_FAILURES_BEFORE_PAUSE) {
      await record("anmeldung.konto-unter-beschuss", { label: "System" }, { versuche: forAccount.used });
    }
    return generic;
  }

  // Gelungene Anmeldung setzt die Zähler zurück, damit ein vergessenes
  // Passwort am Morgen nicht den Rest des Tages blockiert.
  await Promise.all([
    clearBucket(`login-ip:${ip}`),
    clearBucket(`login-sperren:${ip}`),
    clearBucket(`login-konto:${email}`),
    clearBucket(`login-browser:${email}`),
  ]);

  // Mit MFA ist das Passwort erst der erste Faktor. Es gibt jetzt bewusst
  // noch keine echte Sitzung — sonst wäre der zweite Faktor wirkungslos.
  // Ausnahme: ein Browser, der sich nach einem MFA-Code merken liess; dort
  // ist er selbst der zweite Faktor.
  const trusted = await isTrustedBrowser(account.id);
  if (account.totpEnabled && !trusted) {
    await startMfaChallenge(account.id, account.passwordHash);
    await record("anmeldung.mfa-angefordert", { id: account.id, label: account.name });
    redirect("/team/mfa");
  }

  const store = await headers();
  await createSession(account.id, { userAgent: store.get("user-agent"), ip });
  // Ohne MFA: Browser als bekannt vormerken (siehe oben). Nicht mit dem
  // Startpasswort, das kennt noch eine zweite Person.
  if (!account.totpEnabled && !trusted && !account.mustChangePassword) {
    await trustThisBrowser(account.id, store.get("user-agent"));
  }
  await db.update(staff).set({ lastLoginAt: new Date() }).where(eq(staff.id, account.id));
  await record(
    "anmeldung.erfolgreich",
    { id: account.id, label: account.name },
    account.totpEnabled ? { weg: "gemerkter-browser" } : undefined,
  );

  redirect(account.mustChangePassword ? "/team/konto?erstanmeldung=1" : "/team");
}

/**
 * Sperrt die Verbindung, sobald der letzte erlaubte Versuch gescheitert ist.
 * Nur dieser eine löst die Sperre aus, auch wenn alle acht gleichzeitig
 * kamen — sonst wüchse sie sofort auf die längste Dauer.
 */
async function registerIpFailure(ip: string, used: number): Promise<void> {
  if (used < IP_FAILURES_BEFORE_BLOCK) return;

  // Die Sperre wächst mit jeder weiteren am selben Tag: 15, 30, 60 Minuten.
  const blocks = await consume(`login-sperren:${ip}`, 1000, DAY_SECONDS);
  const step = blocks.ok ? Math.min(3, blocks.used) : 3;
  await blockIp(ip, 15 * 2 ** (step - 1), "Zu viele fehlgeschlagene Anmeldungen", "anmeldung");
  await record("anmeldung.gesperrt", { label: "System" }, { versuche: used });
}
