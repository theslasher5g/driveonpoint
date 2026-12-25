"use server";

import { and, eq, gt } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { z } from "zod";
import { record } from "@/lib/audit";
import { assertPermission } from "@/lib/auth/guard";
import { maxCapacityFor } from "@/lib/course-parts";
import { db } from "@/lib/db";
import { lessonTypes, waitlistEntries, type LessonType } from "@/lib/db/schema";
import { formatPrice } from "@/lib/time";
import { notifyWaitlist } from "@/lib/waitlist";

const FIELDS = [
  "name",
  "beschreibung",
  "preis",
  "dauer",
  "pause",
  "plaetze",
  "vorlauf",
  "aktiv",
] as const;

export type PriceState = {
  error?: string;
  ok?: string;
  /** Nur bei einem Fehler: die Eingaben, damit das Formular sie wieder zeigen kann. */
  values?: Record<(typeof FIELDS)[number], string>;
};

/**
 * Beträge werden als Franken eingegeben und als Rappen gespeichert.
 * Gleitkommazahlen würden bei Rabattrechnungen Rundungsfehler ansammeln.
 */
const schema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(2, "Der Name fehlt.").max(80, "Der Name ist zu lang."),
  beschreibung: z.string().trim().max(160, "Die Beschreibung ist zu lang."),
  preis: z.coerce
    .number()
    .min(0, "Der Preis darf nicht negativ sein.")
    .max(10_000, "Der Preis ist unplausibel hoch."),
  dauer: z.coerce.number().int().min(15, "Mindestens 15 Minuten.").max(600),
  pause: z.coerce.number().int().min(0).max(120),
  plaetze: z.coerce.number().int().min(1, "Mindestens ein Platz.").max(100),
  vorlauf: z.coerce.number().int().min(0).max(720),
  aktiv: z.enum(["ja", "nein"]),
});

/** Was sich geändert hat, für das Protokoll: „90.00 → 95.00“. Leer: nichts. */
function changes(before: LessonType, after: LessonType): Record<string, string> {
  const yesNo = (value: boolean) => (value ? "ja" : "nein");
  const result: Record<string, string> = {};
  const compare = (key: string, from: string | number, to: string | number) => {
    if (from !== to) result[key] = `${from} → ${to}`;
  };
  compare("name", before.name, after.name);
  compare("preis", `CHF ${formatPrice(before.priceRappen)}`, `CHF ${formatPrice(after.priceRappen)}`);
  compare("dauer", before.durationMinutes, after.durationMinutes);
  compare("pause", before.bufferMinutes, after.bufferMinutes);
  compare("plaetze", before.capacity, after.capacity);
  compare("vorlauf", before.leadTimeHours, after.leadTimeHours);
  compare("buchbar", yesNo(before.active), yesNo(after.active));
  if (before.shortDescription !== after.shortDescription) result.beschreibung = "geändert";
  return result;
}

/** Mehr Plätze machen ausgebuchte Kurse wieder buchbar — wer wartet, erfährt es. */
async function notifyWaitlists(lessonTypeId: string): Promise<void> {
  const sessions = await db
    .selectDistinct({ startsAt: waitlistEntries.startsAt })
    .from(waitlistEntries)
    .where(and(eq(waitlistEntries.lessonTypeId, lessonTypeId), gt(waitlistEntries.startsAt, new Date())));
  for (const session of sessions) await notifyWaitlist(lessonTypeId, session.startsAt);
}

export async function updateLessonTypeAction(
  _previous: PriceState,
  formData: FormData,
): Promise<PriceState> {
  const user = await assertPermission("preise.verwalten");

  const parsed = schema.safeParse({
    id: formData.get("id"),
    name: formData.get("name"),
    beschreibung: formData.get("beschreibung") ?? "",
    preis: formData.get("preis"),
    dauer: formData.get("dauer"),
    pause: formData.get("pause"),
    plaetze: formData.get("plaetze"),
    vorlauf: formData.get("vorlauf"),
    aktiv: formData.get("aktiv"),
  });

  // React leert das Formular nach jeder Rückmeldung; das Eingetippte kommt mit zurück.
  const reject = (error: string): PriceState => ({
    error,
    values: Object.fromEntries(
      FIELDS.map((field) => [field, String(formData.get(field) ?? "")]),
    ) as PriceState["values"],
  });
  if (!parsed.success) return reject(parsed.error.issues[0].message);

  const input = parsed.data;
  const priceRappen = Math.round(input.preis * 100);

  const saved = await db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(lessonTypes)
      .where(eq(lessonTypes.id, input.id))
      .for("update");
    if (!before) return null;
    // Mehr Plätze, als die Verordnung zulässt, darf niemand verkaufen.
    const max = maxCapacityFor(before.slug);
    if (max !== null && input.plaetze > max) return { tooMany: max };
    const [now] = await tx
      .update(lessonTypes)
      .set({
        name: input.name,
        shortDescription: input.beschreibung,
        priceRappen,
        durationMinutes: input.dauer,
        bufferMinutes: input.pause,
        capacity: input.plaetze,
        leadTimeHours: input.vorlauf,
        active: input.aktiv === "ja",
        updatedAt: new Date(),
      })
      .where(eq(lessonTypes.id, input.id))
      .returning();
    return { before, now };
  });
  if (!saved) return { error: "Dieses Angebot gibt es nicht mehr. Bitte lade die Seite neu." };
  if ("tooMany" in saved) {
    return reject(`Höchstens ${saved.tooMany} Plätze: mehr lässt die Verordnung für diesen Kurs nicht zu.`);
  }

  const changed = changes(saved.before, saved.now);
  if (Object.keys(changed).length > 0) {
    await record("preis.geaendert", { id: user.id, label: user.name }, { angebot: input.name, ...changed });
  }

  if (saved.now.active && saved.now.capacity > saved.before.capacity) {
    // Nach der Antwort: bei einer langen Warteliste dauert der Versand.
    after(() => notifyWaitlists(input.id));
  }

  revalidatePath("/team/preise");
  revalidatePath("/preise");
  revalidatePath("/buchen");
  revalidatePath("/");

  return { ok: `${input.name} gespeichert.` };
}
