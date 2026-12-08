ALTER TABLE `webhooks` ADD `auth_token` text;
--> statement-breakpoint
ALTER TABLE `booking_events` ADD `questions` longtext NOT NULL DEFAULT ('[]');
