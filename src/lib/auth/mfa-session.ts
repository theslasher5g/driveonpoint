import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { db } from "../db";
import { staff } from "../db/schema";
import { env } from "../env";

/**
 * Zwischenstand zwischen Passwort- und MFA-Prüfung.
 *
 * Nach richtigem Passwort, aber vor dem TOTP-Code, gibt es noch keine echte
 * Sitzung — sonst wäre der zweite Faktor wirkungslos: ein gestohlenes
 * Passwort allein reichte dann schon. Dieses Cookie trägt nur, wer geprüft
 * werden muss, signiert und kurzlebig, damit es sich weder fälschen noch
 * lange missbrauchen lässt.
 *
 * Es hängt zusätzlich am Passwort, mit dem es ausgestellt wurde: wer sein
 * Passwort ändert, weil es jemand kennt, entwertet damit auch dessen schon
 * begonnene Anmeldung.
 */

const COOKIE = "dop_mfa_pending";
const VALID_MINUTES = 10;

type Sealed = { staffId: string; expires: number; password: string };
export type PendingMfa = { staffId: string; name: string; mustChangePassword: boolean };

function sign(payload: string): string {
  return createHmac("sha256", env.sessionSecret).update(payload).digest("base64url");
}

/** Nur eine Prüfsumme des Hashes: das Cookie selbst ist lesbar. */
function passwordMark(passwordHash: string): string {
  return sign(`mfa-passwort:${passwordHash}`).slice(0, 22);
}

export async function startMfaChallenge(staffId: string, passwordHash: string): Promise<void> {
  const pending: Sealed = {
    staffId,
    expires: Date.now() + VALID_MINUTES * 60_000,
    password: passwordMark(passwordHash),
  };
  const payload = Buffer.from(JSON.stringify(pending)).toString("base64url");
  const sealed = `${payload}.${sign(payload)}`;

  const store = await cookies();
  store.set(COOKIE, sealed, {
    httpOnly: true,
    sameSite: "lax",
    secure: env.isSecureUrl,
    path: "/team",
    maxAge: VALID_MINUTES * 60,
  });
}

export async function readMfaChallenge(): Promise<PendingMfa | null> {
  const store = await cookies();
  const sealed = store.get(COOKIE)?.value;
  if (!sealed) return null;

  const [payload, signature] = sealed.split(".");
  if (!payload || !signature) return null;
  if (!constantTimeEqual(sign(payload), signature)) return null;

  let parsed: Sealed;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Sealed;
  } catch {
    return null;
  }
  if (typeof parsed.staffId !== "string" || typeof parsed.expires !== "number") return null;
  if (typeof parsed.password !== "string" || parsed.expires < Date.now()) return null;

  const [account] = await db
    .select({ name: staff.name, passwordHash: staff.passwordHash, mustChangePassword: staff.mustChangePassword })
    .from(staff)
    .where(and(eq(staff.id, parsed.staffId), eq(staff.active, true), eq(staff.totpEnabled, true)))
    .limit(1);
  if (!account || !constantTimeEqual(passwordMark(account.passwordHash), parsed.password)) return null;

  return { staffId: parsed.staffId, name: account.name, mustChangePassword: account.mustChangePassword };
}

export async function clearMfaChallenge(): Promise<void> {
  const store = await cookies();
  store.delete({ name: COOKIE, path: "/team" });
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
