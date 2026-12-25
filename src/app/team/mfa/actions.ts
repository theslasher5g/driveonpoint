"use server";

import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { record } from "@/lib/audit";
import { clearMfaChallenge, readMfaChallenge } from "@/lib/auth/mfa-session";
import { checkSecondFactor, SECOND_FACTOR_ERROR } from "@/lib/auth/second-factor";
import { createSession } from "@/lib/auth/session";
import { trustThisBrowser } from "@/lib/auth/trusted-browser";
import { db } from "@/lib/db";
import { staff } from "@/lib/db/schema";
import { blockIp, blockedUntil, clearBucket, consume, refund } from "@/lib/rate-limit";
import { clientIp } from "@/lib/request";

export type MfaChallengeState = {
  error?: string;
  /** Häkchen „Browser merken“, damit es nach einem Tippfehler gesetzt bleibt. */
  remember?: boolean;
};

const MAX_ATTEMPTS = 6;
const WINDOW_SECONDS = 600;

export async function verifyMfaAction(
  _previous: MfaChallengeState,
  formData: FormData,
): Promise<MfaChallengeState> {
  const ip = await clientIp();
  const wantsRemember = formData.get("merken") === "ja";
  const fail = (error: string): MfaChallengeState => ({ error, remember: wantsRemember });

  if (await blockedUntil(ip, "anmeldung")) {
    return fail("Von dieser Verbindung kamen zu viele Anfragen. Bitte später erneut.");
  }

  const pending = await readMfaChallenge();
  if (!pending) {
    await clearMfaChallenge();
    redirect("/team/anmelden?fehler=mfa-abgelaufen");
  }

  // Je Verbindung zählen nur Fehlversuche: beansprucht wird zwar vor der
  // Prüfung, eine gelungene Anmeldung leert den Zähler aber wieder. Sonst
  // stünde in einem Büro die siebte Person vor verschlossener Tür. Die
  // Grenzen je Konto stehen in lib/auth/second-factor.ts.
  const verdict = await consume(`mfa:${ip}`, MAX_ATTEMPTS, WINDOW_SECONDS);
  if (!verdict.ok) return fail("Zu viele Versuche. Bitte in 15 Minuten erneut.");

  const result = await checkSecondFactor(
    { id: pending.staffId, name: pending.name },
    String(formData.get("code") ?? ""),
    "anmeldung",
  );

  if (result === "gesperrt" || result === "verwendet") {
    // Nicht geraten: dafür soll niemand seine Verbindung verlieren. Das Konto
    // kann eine fremde Person gesperrt haben.
    await refund(`mfa:${ip}`);
    return fail(
      result === "gesperrt"
        ? `${SECOND_FACTOR_ERROR.gesperrt} Ein Wiederherstellungscode gilt weiterhin. Hast du dich nicht selbst vertippt, kennt jemand dein Passwort: setze es über „Passwort vergessen“ neu.`
        : SECOND_FACTOR_ERROR.verwendet,
    );
  }
  if (result === "falsch") {
    if (verdict.used === MAX_ATTEMPTS) {
      await blockIp(ip, 15, "Zu viele MFA-Versuche", "anmeldung");
      await record("anmeldung.mfa-gesperrt", { label: "System" }, { staffId: pending.staffId });
    }
    return fail(SECOND_FACTOR_ERROR.falsch);
  }

  await clearBucket(`mfa:${ip}`);
  await clearMfaChallenge();

  const usedRecovery = result === "wiederherstellungscode";
  const account = { id: pending.staffId, label: pending.name };
  const store = await headers();
  await createSession(account.id, { userAgent: store.get("user-agent"), ip });
  // Nicht mit einem Wiederherstellungscode: wer den braucht, hat meist das
  // Gerät verloren — dann soll nicht gleich ein Browser 30 Tage gelten.
  const remember = wantsRemember && !usedRecovery;
  if (remember) await trustThisBrowser(account.id, store.get("user-agent"));
  await db.update(staff).set({ lastLoginAt: new Date() }).where(eq(staff.id, account.id));
  await record("anmeldung.erfolgreich", account, {
    weg: usedRecovery ? "wiederherstellungscode" : "totp",
    browserGemerkt: remember,
  });

  if (usedRecovery) {
    // Wer einen Wiederherstellungscode braucht, hat vermutlich das Gerät
    // verloren — das gehört ins Protokoll für die Administration.
    await record("anmeldung.wiederherstellungscode-verwendet", account);
  }

  redirect(pending.mustChangePassword ? "/team/konto?erstanmeldung=1" : "/team");
}
