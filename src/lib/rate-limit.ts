import "server-only";
import { createHmac } from "node:crypto";
import { and, count, eq, gt, lt, sql } from "drizzle-orm";
import { db } from "./db";
import { ipBlocks, rateLimitHits } from "./db/schema";
import { env } from "./env";

/** `used`: der wievielte Treffer im Zeitfenster dieser war. */
export type RateVerdict =
  | { ok: true; used: number }
  | { ok: false; retryAfterSeconds: number };

/**
 * Wofür eine Sperre gilt. Getrennt, weil eine ausgelöste Formularfalle im
 * selben Netz (Schule, Firmen-WLAN, Mobilfunk) sonst auch das Team aussperrt
 * und umgekehrt ein vertipptes Passwort die Buchung blockiert.
 */
export type BlockScope = "formular" | "anmeldung";

/**
 * Adressen und Mailadressen landen nur als Prüfsumme in der Datenbank, wie in
 * der Datenschutzerklärung zugesagt. Geschlüsselt, weil sich der gesamte
 * IPv4-Raum sonst in Minuten durchrechnen liesse.
 */
function fingerprint(value: string): string {
  return createHmac("sha256", env.sessionSecret).update(value).digest("hex").slice(0, 32);
}

/** Der Zweck vor dem ersten Doppelpunkt bleibt lesbar, der Rest wird verdeckt. */
function bucketKey(bucket: string): string {
  const cut = bucket.indexOf(":");
  if (cut < 0) return bucket;
  return `${bucket.slice(0, cut)}:${fingerprint(bucket.slice(cut + 1))}`;
}

const blockKey = (scope: BlockScope, ip: string) => `${scope}:${fingerprint(ip)}`;

/**
 * Gleitendes Zeitfenster. Zählt die Treffer der letzten `windowSeconds` und
 * verweigert, sobald `limit` erreicht ist.
 *
 * Bewusst in Postgres statt im Arbeitsspeicher: bei mehreren App-Containern
 * hätte jeder sein eigenes Zählwerk, und ein Neustart würde jede Sperre
 * aufheben — beides macht die Begrenzung wirkungslos.
 *
 * Zählen und Eintragen laufen in einer Transaktion mit einer Sperre je
 * Bucket: ohne sie könnten mehrere gleichzeitige Anfragen alle noch unter
 * dem Limit lesen, bevor eine von ihnen ihren Treffer einträgt, und so
 * gemeinsam über das Limit hinaus durchkommen — bei automatisiertem
 * Durchprobieren keine bloss theoretische Lücke.
 *
 * `amount`: so viele Treffer auf einmal beanspruchen, ganz oder gar nicht —
 * etwa eine Buchung mit mehreren Terminen. Muss vor der eigentlichen Arbeit
 * geschehen, nachträglich gezählt laufen gleichzeitige Anfragen durch.
 */
export async function consume(
  rawBucket: string,
  limit: number,
  windowSeconds: number,
  amount = 1,
): Promise<RateVerdict> {
  const bucket = bucketKey(rawBucket);
  const since = new Date(Date.now() - windowSeconds * 1000);

  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${bucket}))`);

    const [existing] = await tx
      .select({ hits: count() })
      .from(rateLimitHits)
      .where(and(eq(rateLimitHits.bucket, bucket), gt(rateLimitHits.occurredAt, since)));

    const used = (existing?.hits ?? 0) + amount;
    if (used > limit) {
      return { ok: false, retryAfterSeconds: windowSeconds };
    }

    await tx.insert(rateLimitHits).values(Array.from({ length: amount }, () => ({ bucket })));
    return { ok: true, used };
  });
}

/**
 * Gibt einen mit consume() beanspruchten Treffer zurück — für Zähler, die nur
 * Fehlversuche zählen sollen: beansprucht wird vor der Prüfung (sonst laufen
 * gleichzeitige Anfragen durch), zurückgegeben, wenn der Versuch gelang.
 */
export async function refund(rawBucket: string): Promise<void> {
  const bucket = bucketKey(rawBucket);
  await db.execute(sql`
    delete from ${rateLimitHits} where id = (
      select id from ${rateLimitHits} where bucket = ${bucket}
      order by occurred_at desc limit 1 for update skip locked
    )`);
}

export async function clearBucket(bucket: string): Promise<void> {
  await db.delete(rateLimitHits).where(eq(rateLimitHits.bucket, bucketKey(bucket)));
}

/**
 * Sperrt eine Adresse für eine bestimmte Dauer.
 *
 * Gesperrt wird ausschliesslich die IP-Adresse. Eine MAC-Adresse steht dem
 * Server nicht zur Verfügung: sie wird beim ersten Router ersetzt und
 * erreicht das Internet nie.
 */
export async function blockIp(
  ip: string,
  minutes: number,
  reason: string,
  scope: BlockScope = "formular",
): Promise<void> {
  if (ip === "unbekannt") return;
  const blockedUntil = new Date(Date.now() + minutes * 60_000);

  await db
    .insert(ipBlocks)
    .values({ ip: blockKey(scope, ip), reason, blockedUntil })
    .onConflictDoUpdate({
      target: ipBlocks.ip,
      // Eine laufende, längere Sperre soll nicht verkürzt werden.
      set: {
        reason,
        blockedUntil: sql`greatest(${ipBlocks.blockedUntil}, ${blockedUntil.toISOString()}::timestamptz)`,
      },
    });
}

export async function blockedUntil(
  ip: string,
  scope: BlockScope = "formular",
): Promise<Date | null> {
  if (ip === "unbekannt") return null;
  const [row] = await db
    .select({ until: ipBlocks.blockedUntil })
    .from(ipBlocks)
    .where(and(eq(ipBlocks.ip, blockKey(scope, ip)), gt(ipBlocks.blockedUntil, new Date())))
    .limit(1);
  return row?.until ?? null;
}

/** Entfernt abgelaufene Sperren und alte Zähler. */
export async function pruneRateLimits(): Promise<void> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  await db.delete(rateLimitHits).where(lt(rateLimitHits.occurredAt, cutoff));
  await db.delete(ipBlocks).where(lt(ipBlocks.blockedUntil, new Date()));
}
