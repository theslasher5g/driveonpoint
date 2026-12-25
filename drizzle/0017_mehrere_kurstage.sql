ALTER TABLE "availability_exceptions" ADD COLUMN "further_days" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "availability_rules" ADD COLUMN "further_days" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "further_days" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "followup_reminded_day" smallint;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "paid_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "payment_method" text;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "charge_waived_at" timestamp with time zone;--> statement-breakpoint
-- Bestehende Kurse über zwei Tage übernehmen: Abstand zum 1. Kurstag und
-- Zürcher Uhrzeit, damit die Angabe über die Zeitumstellung hinweg stimmt.
UPDATE "availability_rules" SET "further_days" = jsonb_build_array(jsonb_build_object('offset', "second_day_offset", 'start', to_char("second_start_time", 'HH24:MI'), 'end', to_char("second_end_time", 'HH24:MI'))) WHERE "second_day_offset" > 0 AND "second_start_time" IS NOT NULL AND "second_end_time" IS NOT NULL;--> statement-breakpoint
UPDATE "availability_exceptions" SET "further_days" = jsonb_build_array(jsonb_build_object('offset', "second_day_offset", 'start', to_char("second_start_time", 'HH24:MI'), 'end', to_char("second_end_time", 'HH24:MI'))) WHERE "second_day_offset" > 0 AND "second_start_time" IS NOT NULL AND "second_end_time" IS NOT NULL;--> statement-breakpoint
UPDATE "bookings" SET "further_days" = jsonb_build_array(jsonb_build_object('offset', ("second_starts_at" AT TIME ZONE 'Europe/Zurich')::date - ("starts_at" AT TIME ZONE 'Europe/Zurich')::date, 'start', to_char("second_starts_at" AT TIME ZONE 'Europe/Zurich', 'HH24:MI'), 'end', to_char("second_ends_at" AT TIME ZONE 'Europe/Zurich', 'HH24:MI'))) WHERE "second_starts_at" IS NOT NULL AND "second_ends_at" IS NOT NULL;--> statement-breakpoint
-- Höchstens zwölf Personen pro VKU-Block (VKUV Art. 7). Eine kleinere
-- eigene Angabe bleibt.
UPDATE "lesson_types" SET "duration_minutes" = 120 WHERE "slug" = 'vku' AND "duration_minutes" = 180;--> statement-breakpoint
UPDATE "lesson_types" SET "capacity" = LEAST("capacity", 12) WHERE "slug" = 'vku';--> statement-breakpoint
-- Nur den alten Standardtext ersetzen, wie in 0013.
UPDATE "lesson_types" SET "short_description" = '8 Stunden an 4 Tagen, inklusive Unterlagen' WHERE "slug" = 'vku' AND "short_description" = '8 Lektionen an 2 Abenden, inklusive Unterlagen';
