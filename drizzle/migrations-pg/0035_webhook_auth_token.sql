ALTER TABLE "webhooks" ADD COLUMN "auth_token" text;
--> statement-breakpoint
ALTER TABLE "booking_events" ADD COLUMN "questions" text DEFAULT '[]' NOT NULL;
