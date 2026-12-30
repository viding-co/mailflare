CREATE TABLE `announcements` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`subject` longtext NOT NULL,
	`body` longtext NOT NULL,
	`require_ack` boolean NOT NULL DEFAULT false,
	`attachment_count` bigint NOT NULL DEFAULT 0,
	`status` varchar(191) NOT NULL,
	`scheduled_at` bigint,
	`started_at` bigint,
	`sent_at` bigint,
	`created_at` bigint NOT NULL,
	CONSTRAINT `announcements_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `announcement_recipients` (
	`id` varchar(191) NOT NULL,
	`announcement_id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`message_id` longtext,
	`delivered_at` bigint,
	`acknowledged_at` bigint,
	CONSTRAINT `announcement_recipients_id` PRIMARY KEY(`id`),
	CONSTRAINT `announcement_recipients_unique_idx` UNIQUE(`announcement_id`,`user_id`)
);
--> statement-breakpoint
ALTER TABLE `announcement_recipients` ADD CONSTRAINT `announcement_recipients_announcement_id_announcements_id_fk` FOREIGN KEY (`announcement_id`) REFERENCES `announcements`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `announcement_recipients` ADD CONSTRAINT `announcement_recipients_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `announcements` ADD CONSTRAINT `announcements_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `announcement_recipients_user_idx` ON `announcement_recipients` (`user_id`,`acknowledged_at`);
--> statement-breakpoint
CREATE INDEX `announcements_status_idx` ON `announcements` (`status`,`scheduled_at`);
