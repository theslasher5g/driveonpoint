CREATE TABLE "review_requests" (
	"email_hash" text PRIMARY KEY NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "bookings_lesson_start_idx" ON "bookings" USING btree ("lesson_type_id","starts_at");