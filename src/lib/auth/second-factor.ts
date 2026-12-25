import "server-only";
import { and, eq } from "drizzle-orm";
import { record } from "../audit";
import { db } from "../db";
import { staff } from "../db/schema";
import { clearBucket, consume, refund } from "../rate-limit";
import { consumeRecoveryCode, decryptSecret, verifyTotp } from "./totp";

/**
 * Prüft den zweiten Faktor — der einzige Weg dafür, bei der Anmeldung wie
 * unter „Mein Konto“. Damit gelten Zähler, Protokoll und die Regel „jeder
 * Code nur einmal“ überall gleich.
 *
 * Ein sechsstelliger Code hat nur eine Million Möglichkeiten, das
 * Durchprobieren muss also hart gebremst werden: sechs Fehlversuche in zehn
 * Minuten und dreissig am Tag. Ohne die Tagesgrenze blieben rund 860 Versuche
 * täglich, genug für einen Treffer innert Monaten.
 *
 * Wer das Passwort kennt, kann diese Grenze absichtlich ausschöpfen. Damit
 * sperrt er die rechtmässige Person nicht aus:
 * - Gemerkte Browser verlangen gar keinen Code.
 * - Wiederherstellungscodes zählen hier nicht mit und gelten immer. Mit rund
 *   49 Bit sind sie nicht zu erraten; gebremst sind sie nur je Verbindung.
 * - Ein neues Passwort („Passwort vergessen“) entzieht dem Angriff die
 *   Grundlage. Der Tageszähler bleibt dabei stehen, sonst könnte ihn
 *   zurücksetzen, wer das Postfach übernommen hat.
 * Ohne all das bleibt: bis zu einen Tag warten oder die Administration
 * setzt MFA zurück.
 */
const MAX_FAILURES = 6;
const WINDOW_SECONDS = 600;
const MAX_FAILURES_PER_DAY = 30;
const DAY_SECONDS = 86_400;

/** Getrennte Zähler: eine gekaperte Sitzung soll die Anmeldung nicht sperren. */
export type SecondFactorPurpose = "anmeldung" | "konto";

export type SecondFactorResult = "ok" | "wiederherstellungscode" | "falsch" | "verwendet" | "gesperrt";

export const SECOND_FACTOR_ERROR: Record<
  Exclude<SecondFactorResult, "ok" | "wiederherstellungscode">,
  string
> = {
  falsch: "Der Code stimmt nicht.",
  verwendet: "Dieser Code wurde eben schon verwendet. Warte auf den nächsten.",
  gesperrt: "Zu viele falsche Codes für dieses Konto. Bitte später erneut.",
};

function buckets(staffId: string, purpose: SecondFactorPurpose) {
  return { short: `mfa-${purpose}:${staffId}`, day: `mfa-${purpose}-tag:${staffId}` };
}

export async function checkSecondFactor(
  account: { id: string; name: string },
  input: string,
  purpose: SecondFactorPurpose,
): Promise<SecondFactorResult> {
  const code = input.replace(/\s+/g, "");
  const wrong = () =>
    record(`${purpose}.mfa-code-falsch`, { id: account.id, label: account.name });

  // Mit Bindestrich, sodass sich beides nicht verwechseln lässt. Nur bei der
  // Anmeldung: dort fehlt vielleicht das Gerät.
  if (purpose === "anmeldung" && code.includes("-")) {
    if (await redeemRecoveryCode(account.id, code)) return "wiederherstellungscode";
    await wrong();
    return "falsch";
  }
  // Offensichtlich kein Code: kein Rateversuch, zählt nicht gegen das Konto.
  if (!/^\d{6}$/.test(code)) return "falsch";

  // Vor der Prüfung beanspruchen, sonst laufen gleichzeitige Versuche alle
  // noch unter der Grenze durch. Gelingt der Versuch, wird zurückgegeben.
  const { short, day } = buckets(account.id, purpose);
  const inWindow = await consume(short, MAX_FAILURES, WINDOW_SECONDS);
  if (!inWindow.ok) return "gesperrt";
  const today = await consume(day, MAX_FAILURES_PER_DAY, DAY_SECONDS);
  if (!today.ok) {
    await refund(short);
    return "gesperrt";
  }

  const [row] = await db
    .select({ totpSecret: staff.totpSecret })
    .from(staff)
    .where(and(eq(staff.id, account.id), eq(staff.totpEnabled, true)))
    .limit(1);
  const secret = row?.totpSecret ? decryptSecret(row.totpSecret) : null;

  if (!secret || !verifyTotp(secret, code)) {
    await wrong();
    if (inWindow.used === MAX_FAILURES || today.used === MAX_FAILURES_PER_DAY) {
      await record(`${purpose}.mfa-gesperrt`, { label: "System" }, { staffId: account.id });
    }
    return "falsch";
  }

  if (!(await claimTotp(account.id, code))) return "verwendet";
  await Promise.all([clearBucket(short), refund(day)]);
  return "ok";
}

/**
 * Ein Code gilt rund 90 Sekunden (ein Zeitfenster vor und zurück). Wer ihn in
 * der Zeit mitliest — über die Schulter, per Bildschirmfreigabe — könnte ihn
 * sonst ein zweites Mal verwenden. Deshalb gilt jeder nur einmal, egal wo.
 */
export async function claimTotp(staffId: string, code: string): Promise<boolean> {
  return (await consume(`totp-verwendet:${staffId}:${code}`, 1, 120)).ok;
}

/** Nach einem MFA-Reset: das alte Geheimnis ist weg, die Zähler dazu auch. */
export async function clearSecondFactorLimits(staffId: string): Promise<void> {
  for (const purpose of ["anmeldung", "konto"] as const) {
    const { short, day } = buckets(staffId, purpose);
    await Promise.all([clearBucket(short), clearBucket(day)]);
  }
}

/**
 * Löst einen Wiederherstellungscode ein. Die Zeile ist dabei gesperrt: zwei
 * gleichzeitige Anfragen mit demselben Code sähen ihn sonst beide als
 * unbenutzt und kämen beide hinein.
 */
async function redeemRecoveryCode(staffId: string, code: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ codes: staff.mfaRecoveryCodes })
      .from(staff)
      .where(and(eq(staff.id, staffId), eq(staff.totpEnabled, true)))
      .for("update");
    if (!row?.codes) return false;

    const result = consumeRecoveryCode(row.codes, code);
    if (!result.matched) return false;
    await tx
      .update(staff)
      .set({ mfaRecoveryCodes: result.codes, updatedAt: new Date() })
      .where(eq(staff.id, staffId));
    return true;
  });
}
