CREATE TABLE `deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`participant_id` text NOT NULL,
	`status` text NOT NULL,
	`branch` text NOT NULL,
	`commit` text NOT NULL,
	`pr_url` text,
	`deploy_env` text,
	`contract_version` integer,
	`contract_check` text NOT NULL,
	`differences` text,
	`note` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `deliveries_room_idx` ON `deliveries` (`room_id`,`created_at`);