"use server";

import { eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { record } from "@/lib/audit";
import { db } from "@/lib/db";
import { waitlistEntries } from "@/lib/db/schema";
import { isLinkToken } from "@/lib/form-input";
import { consume } from "@/lib/rate-limit";
import { clientIp } from "@/lib/request";

/** Von der Warteliste streichen, über den Link aus der Mail. Der Eintrag ist danach ganz weg. */
export async function leaveWaitlistAction(formData: FormData): Promise<void> {
  const token = String(formData.get("token") ?? "");
  if (!isLinkToken(token)) redirect("/");

  const outcome = await leave(token);
  // Stand niemand (mehr) mit diesem Link auf der Liste, sagt das die Seite
  // dahinter; "erledigt" nur, wenn wirklich ein Eintrag gelöscht wurde.
  if (outcome === "erledigt") redirect("/warteliste/austragen/erledigt");
  redirect(
    outcome === "unveraendert"
      ? `/warteliste/austragen/${token}`
      : `/warteliste/austragen/${token}?fehler=${outcome}`,
  );
}

async function leave(
  token: string,
): Promise<"erledigt" | "unveraendert" | "zu-viele-anfragen" | "technisch"> {
  try {
    const ip = await clientIp();
    const verdict = await consume(`absage:${ip}`, 20, 3600);
    if (!verdict.ok) return "zu-viele-anfragen";

    const removed = await db
      .delete(waitlistEntries)
      .where(eq(waitlistEntries.token, token))
      .returning({ id: waitlistEntries.id });
    if (removed.length === 0) return "unveraendert";

    await record("warteliste.ausgetragen", { label: "Kundschaft" });
    return "erledigt";
  } catch (error) {
    console.error("Austragen von der Warteliste ist fehlgeschlagen:", error);
    return "technisch";
  }
}
