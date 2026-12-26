"use server";

import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import QRCode from "qrcode";
import { record } from "@/lib/audit";
import { notifyAccountChange } from "@/lib/auth/account-mail";
import { requireUser } from "@/lib/auth/guard";
import { checkSecondFactor, claimTotp, SECOND_FACTOR_ERROR } from "@/lib/auth/second-factor";
import {
  createSession,
  destroyAllSessions,
  hashPassword,
  newCalendarToken,
  verifyPassword,
} from "@/lib/auth/session";
import {
  decryptSecret,
  encryptSecret,
  formatSecretForDisplay,
  generateRecoveryCodes,
  generateSecret,
  otpauthUrl,
  verifyTotp,
} from "@/lib/auth/totp";
import { forgetTrustedBrowsers } from "@/lib/auth/trusted-browser";
import { db } from "@/lib/db";
import { staff, trustedBrowsers } from "@/lib/db/schema";
import { consume } from "@/lib/rate-limit";
import { clientIp } from "@/lib/request";
import { site } from "@/lib/site";

export type AccountState = { error?: string; ok?: string };

const schema = z
  .object({
    aktuell: z.string().min(1, "Bitte gib dein aktuelles Passwort ein."),
    neu: z
      .string()
      .min(12, "Das neue Passwort braucht mindestens 12 Zeichen.")
      .max(200, "Das Passwort ist zu lang."),
    wiederholung: z.string(),
  })
  .refine((value) => value.neu === value.wiederholung, {
    message: "Die beiden neuen Passwörter stimmen nicht überein.",
  })
  .refine((value) => value.neu !== value.aktuell, {
    message: "Das neue Passwort muss sich vom alten unterscheiden.",
  });

/**
 * Prüft das aktuelle Passwort und liefert die Fehlermeldung, falls es nicht
 * stimmt. Ein gemeinsamer Zähler für alles, was das Passwort verlangt: er
 * begrenzt das Durchprobieren durch jemanden, der einen unbeaufsichtigten
 * Rechner vorfindet.
 */
async function confirmPassword(staffId: string, password: string): Promise<string | null> {
  const verdict = await consume(`passwortwechsel:${staffId}`, 10, 900);
  if (!verdict.ok) return "Zu viele Versuche. Bitte in 15 Minuten erneut.";

  const [account] = await db
    .select({ passwordHash: staff.passwordHash })
    .from(staff)
    .where(eq(staff.id, staffId))
    .limit(1);
  if (!account) return "Konto nicht gefunden.";

  return (await verifyPassword(account.passwordHash, password))
    ? null
    : "Das aktuelle Passwort stimmt nicht.";
}

export async function changePasswordAction(
  _previous: AccountState,
  formData: FormData,
): Promise<AccountState> {
  const user = await requireUser();
  const ip = await clientIp();

  const parsed = schema.safeParse({
    aktuell: formData.get("aktuell"),
    neu: formData.get("neu"),
    wiederholung: formData.get("wiederholung"),
  });

  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const refused = await confirmPassword(user.id, parsed.data.aktuell);
  if (refused) return { error: refused };

  await db
    .update(staff)
    .set({
      passwordHash: await hashPassword(parsed.data.neu),
      mustChangePassword: false,
      // Mit dem Startpasswort war eine zweite Person im Spiel. Wer es kannte,
      // soll auch den Kalender-Link nicht behalten. Bei einem gewöhnlichen
      // Wechsel bleibt der Link, sonst bräche jedes Abonnement ab; erneuern
      // lässt er sich daneben von Hand.
      ...(user.mustChangePassword ? { calendarToken: newCalendarToken() } : {}),
      updatedAt: new Date(),
    })
    .where(eq(staff.id, user.id));

  // Alle bestehenden Sitzungen fallen weg — wer das alte Passwort kannte,
  // ist damit auch auf fremden Geräten draussen. Danach gleich eine neue
  // Sitzung für dieses Gerät, sonst fliegt die eigene Person raus.
  await destroyAllSessions(user.id);
  const store = await headers();
  await createSession(user.id, { userAgent: store.get("user-agent"), ip });

  await record("passwort.geaendert", { id: user.id, label: user.name });
  notifyAccountChange(user, "passwort-geaendert");
  // Das ganze Layout: mit dem Startpasswort war alles ausser „Mein Konto“
  // gesperrt, und der Hinweis oben auf dieser Seite muss verschwinden.
  revalidatePath("/team", "layout");

  return { ok: "Passwort geändert. Andere Geräte wurden abgemeldet." };
}

export async function rotateCalendarTokenAction(): Promise<void> {
  const user = await requireUser();

  await db
    .update(staff)
    .set({ calendarToken: newCalendarToken(), updatedAt: new Date() })
    .where(eq(staff.id, user.id));

  await record("kalenderlink.erneuert", { id: user.id, label: user.name });
  revalidatePath("/team/konto");
}

// --- Zwei-Faktor-Authentifizierung (MFA) -----------------------------------

export type MfaSetupState = {
  error?: string;
  qrDataUrl?: string;
  secretDisplay?: string;
};

/**
 * Startet die Einrichtung: neues Geheimnis erzeugen, verschlüsselt ablegen,
 * aber `totpEnabled` bleibt aus, bis ein Code bestätigt, dass die App richtig
 * eingerichtet ist. Ein erneuter Aufruf ersetzt ein vorheriges, noch nicht
 * bestätigtes Geheimnis — sonst bliebe nach einem Abbruch ein verwaistes
 * zurück, das QR-Code und tatsächlich gespeicherter Wert auseinanderlaufen
 * liesse.
 *
 * Verlangt das Passwort: sonst könnte jemand an einem offenen Gerät sein
 * eigenes Telefon als zweiten Faktor eintragen und die rechtmässige Person
 * damit dauerhaft aussperren.
 */
export async function startMfaSetupAction(
  _previous: MfaSetupState,
  formData: FormData,
): Promise<MfaSetupState> {
  const user = await requireUser();

  if (user.totpEnabled) {
    return { error: "MFA ist bereits eingerichtet. Zuerst deaktivieren, um es neu einzurichten." };
  }

  const password = String(formData.get("passwort") ?? "").slice(0, 200);
  if (!password) return { error: "Bitte gib dein aktuelles Passwort ein." };
  const refused = await confirmPassword(user.id, password);
  if (refused) return { error: refused };

  const secret = generateSecret();

  await db
    .update(staff)
    .set({ totpSecret: encryptSecret(secret), updatedAt: new Date() })
    .where(eq(staff.id, user.id));

  const url = otpauthUrl(secret, user.email, site.name);
  const qrDataUrl = await QRCode.toDataURL(url, { margin: 1, width: 240 });

  return { qrDataUrl, secretDisplay: formatSecretForDisplay(secret) };
}

export type MfaConfirmState = { error?: string; codes?: string[] };

export async function confirmMfaSetupAction(
  _previous: MfaConfirmState,
  formData: FormData,
): Promise<MfaConfirmState> {
  const user = await requireUser();
  const code = String(formData.get("code") ?? "").replace(/\s+/g, "");

  // Sonst gäbe es hier neue Wiederherstellungscodes an der Prüfung in
  // regenerateRecoveryCodesAction vorbei.
  if (user.totpEnabled) return { error: "MFA ist bereits eingerichtet." };

  const verdict = await consume(`mfa-einrichten:${user.id}`, 10, 600);
  if (!verdict.ok) return { error: "Zu viele Versuche. Bitte in 10 Minuten erneut." };

  const [account] = await db
    .select({ totpSecret: staff.totpSecret })
    .from(staff)
    .where(eq(staff.id, user.id))
    .limit(1);

  const secret = account?.totpSecret ? decryptSecret(account.totpSecret) : null;
  if (!account?.totpSecret || !secret) {
    return { error: "Keine Einrichtung im Gang. Bitte von vorne beginnen." };
  }
  const { totpSecret } = account;

  if (!verifyTotp(secret, code)) {
    return { error: "Der Code stimmt nicht. Prüfe die Uhrzeit deines Geräts." };
  }
  if (!(await claimTotp(user.id, code))) return { error: SECOND_FACTOR_ERROR.verwendet };

  const { plain, stored } = generateRecoveryCodes();

  const enabled = await db.transaction(async (tx) => {
    const updated = await tx
      .update(staff)
      .set({
        totpEnabled: true,
        totpConfirmedAt: new Date(),
        mfaRecoveryCodes: stored,
        updatedAt: new Date(),
      })
      // Nur für genau das Geheimnis, das eben bestätigt wurde.
      .where(
        and(eq(staff.id, user.id), eq(staff.totpEnabled, false), eq(staff.totpSecret, totpSecret)),
      )
      .returning({ id: staff.id });
    // Bisher genügte überall das Passwort. Kein Browser soll aus dieser Zeit
    // als gemerkt gelten und den Code überspringen.
    await tx.delete(trustedBrowsers).where(eq(trustedBrowsers.staffId, user.id));
    return updated.length > 0;
  });
  if (!enabled) return { error: "Die Einrichtung wurde neu gestartet. Bitte von vorne beginnen." };

  await record("konto.mfa-eingerichtet", { id: user.id, label: user.name });
  notifyAccountChange(user, "mfa-eingerichtet");
  revalidatePath("/team/konto");

  return { codes: plain };
}

const disableSchema = z.object({ code: z.string().min(1, "Bitte gib deinen Code ein.") });

/** Deaktivieren braucht einen frischen Code — ein blosser Klick reicht nicht. */
export async function disableMfaAction(
  _previous: AccountState,
  formData: FormData,
): Promise<AccountState> {
  const user = await requireUser();

  const parsed = disableSchema.safeParse({ code: formData.get("code") });
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const checked = await checkSecondFactor(user, parsed.data.code, "konto");
  if (checked !== "ok" && checked !== "wiederherstellungscode") {
    return { error: SECOND_FACTOR_ERROR[checked] };
  }

  await db
    .update(staff)
    .set({
      totpEnabled: false,
      totpSecret: null,
      totpConfirmedAt: null,
      mfaRecoveryCodes: null,
      updatedAt: new Date(),
    })
    .where(eq(staff.id, user.id));

  // Wird MFA später wieder eingerichtet, sollen alte Browser nicht
  // einfach weiter gelten.
  await forgetTrustedBrowsers(user.id);

  await record("konto.mfa-deaktiviert", { id: user.id, label: user.name });
  notifyAccountChange(user, "mfa-deaktiviert");
  revalidatePath("/team/konto");

  return { ok: "MFA ist deaktiviert." };
}

/** Alle gemerkten Browser vergessen: überall wieder mit MFA-Code anmelden. */
export async function forgetBrowsersAction(): Promise<void> {
  const user = await requireUser();
  await forgetTrustedBrowsers(user.id);
  await record("konto.browser-vergessen", { id: user.id, label: user.name });
  revalidatePath("/team/konto");
}

export type RecoveryCodesState = { error?: string; codes?: string[] };

/** Neue Wiederherstellungscodes — die alten werden dabei alle entwertet. */
export async function regenerateRecoveryCodesAction(
  _previous: RecoveryCodesState,
  formData: FormData,
): Promise<RecoveryCodesState> {
  const user = await requireUser();

  const parsed = disableSchema.safeParse({ code: formData.get("code") });
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  if (!user.totpEnabled) return { error: "MFA ist nicht eingerichtet." };

  const checked = await checkSecondFactor(user, parsed.data.code, "konto");
  if (checked !== "ok" && checked !== "wiederherstellungscode") {
    return { error: SECOND_FACTOR_ERROR[checked] };
  }

  const { plain, stored } = generateRecoveryCodes();

  await db
    .update(staff)
    .set({ mfaRecoveryCodes: stored, updatedAt: new Date() })
    .where(eq(staff.id, user.id));

  await record("konto.mfa-codes-erneuert", { id: user.id, label: user.name });
  revalidatePath("/team/konto");

  return { codes: plain };
}

/** Mails bei Änderungen im eigenen Kalender ein- oder ausschalten. */
export async function setBookingMailsAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const on = formData.get("an") === "ja";
  await db.update(staff).set({ bookingMails: on, updatedAt: new Date() }).where(eq(staff.id, user.id));
  revalidatePath("/team/konto");
}
