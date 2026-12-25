import "server-only";
import { sql } from "drizzle-orm";
import { db } from "./db";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Normale Verbindung oder eine laufende Transaktion. */
export type Executor = typeof db | Tx;

/**
 * Sperrt die Termine dieser Personen bis zum Ende der Transaktion. Alles, was
 * an ihren Terminen etwas ändert — buchen, verschieben, einen Kurs absagen,
 * eine Abwesenheit eintragen —, läuft dadurch nacheinander statt
 * gleichzeitig, und jede Prüfung danach sieht den aktuellen Stand.
 *
 * Immer in derselben Reihenfolge sperren: zwei Vorgänge mit denselben beiden
 * Personen warteten sonst gegenseitig aufeinander. Innerhalb der Transaktion
 * nur noch `tx` verwenden, nie `db`: jede weitere Verbindung käme aus
 * demselben Vorrat, auf den die wartenden Vorgänge schon warten.
 */
export async function lockStaff(tx: Tx, staffIds: Iterable<string>): Promise<void> {
  for (const id of [...new Set(staffIds)].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${id}))`);
  }
}
