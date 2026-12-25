import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

// Kein Abbruch bei fehlendem Wert: Next lädt dieses Modul auch beim Bauen,
// wo es noch keine Datenbank gibt. Der Pool baut die Verbindung ohnehin erst
// bei der ersten Abfrage auf, und src/instrumentation.ts prüft beim
// Serverstart, dass DATABASE_URL gesetzt ist.
const connectionString =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/driveonpoint";

// Next.js lädt Module im Dev-Modus mehrfach neu; ohne Zwischenspeicher
// entstünde bei jedem Neuladen ein weiterer Verbindungspool.
const globalForDb = globalThis as unknown as { __dopPool?: Pool };

function createPool(): Pool {
  const created = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    // Eine hängengebliebene Abfrage oder Transaktion hielte sonst ihre
    // Verbindung und ihre Sperren für immer; zehn davon, und die ganze Seite
    // steht. Migrationen laufen über eine eigene Verbindung ohne diese
    // Grenzen (siehe bootstrap.ts).
    statement_timeout: 30_000,
    idle_in_transaction_session_timeout: 60_000,
  });
  // Bricht eine unbenutzte Verbindung ab (Neustart der Datenbank), meldet der
  // Pool das als Ereignis. Hört niemand zu, beendet Node den ganzen Prozess.
  // Mehr ist nicht zu tun: der Pool verwirft die Verbindung selbst.
  created.on("error", (error) => {
    console.error("Unbenutzte Datenbankverbindung abgebrochen:", error);
  });
  return created;
}

const pool = globalForDb.__dopPool ?? createPool();

if (process.env.NODE_ENV !== "production") {
  globalForDb.__dopPool = pool;
}

export const db = drizzle(pool, { schema });
export { connectionString, pool };
