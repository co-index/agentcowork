ALTER TABLE `feedback` ADD `fixed_in` text;--> statement-breakpoint
ALTER TABLE `feedback` ADD `data_affected` integer DEFAULT false NOT NULL;