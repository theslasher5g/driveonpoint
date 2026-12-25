import { databaseStatus } from "@/lib/db/readiness";

export const dynamic = "force-dynamic";

/**
 * Prüft, ob die Anwendung ihre Datenbank erreicht und diese auf Stand ist.
 * Für Docker und die Serverüberwachung (deploy/ressourcen.sh) — sie liest den
 * Text mit, beim Umformulieren dort nachziehen. Öffentlich erreichbar, darum
 * keine Einzelheiten; die stehen im Protokoll des Containers.
 */
export async function GET() {
  const status = await databaseStatus();
  if (status === "ok") return Response.json({ status });
  return Response.json({ status: `datenbank ${status}` }, { status: 503 });
}
