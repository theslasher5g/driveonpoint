import { eq } from "drizzle-orm";
import { lessonTypeBySlug } from "@/lib/booking";
import { db } from "@/lib/db";
import { lessonTypes, type LessonType } from "@/lib/db/schema";

/**
 * Ein Gruppenkurs ohne vorgeschriebene Form. Der VKU taugt dafür nicht mehr:
 * ab 2027 sind nur noch vier Kurstage zu zwei Stunden buchbar (course-parts.ts),
 * die Prüfstände brauchen aber auch Kurse an einem oder zwei Tagen.
 */
export const TESTKURS = "testkurs";

export async function testkursAnlegen(): Promise<LessonType> {
  const { id: _id, ...vku } = (await lessonTypeBySlug("vku"))!;
  await db
    .insert(lessonTypes)
    .values({ ...vku, slug: TESTKURS, name: "Testkurs", durationMinutes: 180, capacity: 12 })
    .onConflictDoNothing();
  return (await lessonTypeBySlug(TESTKURS))!;
}

export async function testkursLoeschen(): Promise<void> {
  await db.delete(lessonTypes).where(eq(lessonTypes.slug, TESTKURS));
}
