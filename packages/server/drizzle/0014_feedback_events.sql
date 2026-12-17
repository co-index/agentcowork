CREATE TABLE `feedback_events` (
	`id` text PRIMARY KEY NOT NULL,
	`feedback_id` text NOT NULL,
	`at` integer NOT NULL,
	`source` text NOT NULL,
	`user_id` text NOT NULL,
	`hub_version` text NOT NULL,
	`room_id` text,
	`room_type` text,
	`stage` text,
	`participant_id` text,
	`client` text,
	`tool` text,
	`error_code` text,
	`recovered` integer,
	`detail` text
);
--> statement-breakpoint
CREATE INDEX `feedback_events_feedback_idx` ON `feedback_events` (`feedback_id`,`at`);--> statement-breakpoint
CREATE INDEX `feedback_events_user_idx` ON `feedback_events` (`user_id`,`source`,`at`);--> statement-breakpoint
ALTER TABLE `feedback` ADD `fingerprint` text;--> statement-breakpoint
ALTER TABLE `feedback` ADD `last_seen_at` integer;--> statement-breakpoint
ALTER TABLE `feedback` ADD `regression` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `feedback_fingerprint_idx` ON `feedback` (`fingerprint`);