"use server";

import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { record } from "@/lib/audit";
import { lessonTypeBySlug } from "@/lib/booking";
import { sendWaitlistConfirmation } from "@/lib/booking-mail";
import { redeemSolution } from "@/lib/captcha";
import { db } from "@/lib/db";
import { waitlistEntries } from "@/lib/db/schema";
import { admitAttempt, claimMailTo, claimQuota } from "@/lib/form-guard";
import {
  isDayParam,
  isTimeParam,
  mailAddress,
  personName,
  phoneNumber,
  text,
} from "@/lib/form-input";
import { isRecipientRejected } from "@/lib/mail";
import { rawPhoneFrom } from "@/lib/phone";
import { clientIp, hashIp } from "@/lib/request";
import { site } from "@/lib/site";
import { zurichToInstant } from "@/lib/time";
import { isSessionFull } from "@/lib/waitlist";

export type WaitlistState = {
  ok?: boolean;
  /** Ist doch ein Platz frei, zeigt das Formular statt eines Fehlers den Buchungslink. */
  bookable?: boolean;
  error?: string;
  fieldErrors?: Record<string, string>;
  values?: Record<string, string>;
};

const schema = z.object({
  angebot: z.string().regex(/^[\w-]{1,60}$/, "Für dieses Angebot gibt es keine Warteliste."),
  tag: z.string().refine(isDayParam, "Ungültiges Datum."),
  zeit: z.string().refine(isTimeParam, "Ungültige Uhrzeit."),
  name: personName,
  email: mailAddress,
  telefon: phoneNumber,
});

const PERSON_FIELDS = new Set(["name", "email", "telefon"]);

export async function joinWaitlistAction(
  previous: WaitlistState,
  formData: FormData,
): Promise<WaitlistState> {
  let result: WaitlistState;
  try {
    result = await join(previous, formData);
  } catch (error) {
    // Etwa die Datenbank kurz weg: das Eingetippte soll stehen bleiben.
    console.error("Eintrag auf die Warteliste ist fehlgeschlagen:", error);
    result = {
      error: `Das hat gerade nicht geklappt, der Fehler liegt bei uns. Versuch es in ein paar Minuten noch einmal oder ruf uns an: ${site.contact.phone}`,
    };
  }
  if (result.ok) return result;

  return {
    ...result,
    values: {
      name: text(formData, "name").slice(0, 600),
      email: text(formData, "email").slice(0, 600),
      telefon: rawPhoneFrom(formData),
    },
  };
}

async function join(
  _previous: WaitlistState,
  formData: FormData,
): Promise<WaitlistState> {
  const ip = await clientIp();
  const refused = await admitAttempt("warteliste", ip, formData);
  if (refused) return { error: refused };

  const parsed = schema.safeParse({
    angebot: text(formData, "angebot"),
    tag: text(formData, "tag"),
    zeit: text(formData, "zeit"),
    name: text(formData, "name"),
    email: text(formData, "email"),
    telefon: rawPhoneFrom(formData),
  });

  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0]);
      if (!PERSON_FIELDS.has(key)) return { error: issue.message };
      fieldErrors[key] ??= issue.message;
    }
    return { error: "Bitte prüfe die markierten Felder.", fieldErrors };
  }

  if (
    !(await redeemSolution(
      "warteliste",
      formData.get("captcha") as string | null,
    ))
  ) {
    return {
      error:
        "Die Sicherheitsprüfung ist nicht durchgelaufen. Warte einen Moment und sende noch einmal.",
    };
  }

  const input = parsed.data;
  const lessonType = await lessonTypeBySlug(input.angebot);
  if (!lessonType || !lessonType.active || lessonType.capacity <= 1) {
    return { error: "Für dieses Angebot gibt es keine Warteliste." };
  }

  // Nur für einen Kurstermin, den es gibt und der voll ist. Ist inzwischen
  // ein Platz frei, direkt buchen statt warten.
  if (!(await isSessionFull(lessonType, input.tag, input.zeit))) {
    return { bookable: true };
  }

  if (!(await claimQuota("warteliste", ip))) {
    return {
      error: `Zu viele Anfragen von dieser Verbindung. Bitte versuche es später oder ruf uns an: ${site.contact.phone}`,
    };
  }

  const startsAt = zurichToInstant(input.tag, input.zeit);
  const [existing] = await db
    .select({ id: waitlistEntries.id })
    .from(waitlistEntries)
    .where(
      and(
        eq(waitlistEntries.lessonTypeId, lessonType.id),
        eq(waitlistEntries.startsAt, startsAt),
        sql`lower(${waitlistEntries.email}) = ${input.email}`,
      ),
    )
    .limit(1);

  // Wer schon drauf steht, bekommt dieselbe Antwort — ohne zweite Mail und
  // ohne zu verraten, welche Adressen eingetragen sind.
  if (existing) return { ok: true };

  const token = randomBytes(24).toString("base64url");
  await db.insert(waitlistEntries).values({
    lessonTypeId: lessonType.id,
    startsAt,
    name: input.name,
    email: input.email,
    phone: input.telefon,
    token,
  });

  // Hat diese Adresse gerade schon mehrere automatische Mails bekommen, fällt
  // die Bestätigung weg; der Eintrag steht, und die Mail bei einem freien
  // Platz enthält den Link zum Austragen ebenso.
  if (await claimMailTo(input.email, "bestaetigung")) {
    try {
      await sendWaitlistConfirmation({
        to: input.email,
        name: input.name,
        lessonName: lessonType.name,
        day: input.tag,
        time: input.zeit,
        removeToken: token,
      });
    } catch (error) {
      // Der Eintrag steht; die Mail ist nur die Bestätigung dazu.
      console.error("Wartelisten-Bestätigung konnte nicht versendet werden:", error);
      // Ausser die Adresse gibt es nicht: dann käme auch "Platz frei" nie an.
      if (isRecipientRejected(error)) {
        await db.delete(waitlistEntries).where(eq(waitlistEntries.token, token));
        return {
          error: "Bitte prüfe die markierten Felder.",
          fieldErrors: {
            email: "An diese Adresse lässt sich keine Mail zustellen. Hast du dich vertippt?",
          },
        };
      }
    }
  }

  await record(
    "warteliste.eingetragen",
    { label: "Website" },
    {
      angebot: lessonType.name,
      termin: `${input.tag} ${input.zeit}`,
      adresse: hashIp(ip),
    },
  );

  return { ok: true };
}
