ALTER TABLE `segments` ADD COLUMN `status` text DEFAULT 'confirmed' NOT NULL;
--> statement-breakpoint
ALTER TABLE `segments` ADD COLUMN `change_note` text;
--> statement-breakpoint
ALTER TABLE `segments` ADD COLUMN `changed_at` integer;
--> statement-breakpoint
ALTER TABLE `segments` ADD COLUMN `source_sender` text;
--> statement-breakpoint
ALTER TABLE `segments` ADD COLUMN `source_subject` text;
--> statement-breakpoint
ALTER TABLE `segments` ADD COLUMN `source_date` text;
--> statement-breakpoint
ALTER TABLE `segments` ADD COLUMN `city` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `segments` ADD COLUMN `from_city` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `segments` ADD COLUMN `to_city` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `segments` ADD COLUMN `cancel_by` text;
--> statement-breakpoint
ALTER TABLE `segments` ADD COLUMN `auto_key` text;
--> statement-breakpoint
ALTER TABLE `checklist_items` ADD COLUMN `auto_key` text;
--> statement-breakpoint
ALTER TABLE `checklist_items` ADD COLUMN `segment_id` integer;
--> statement-breakpoint
CREATE TABLE `dismissed_auto` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`trip_id` integer NOT NULL,
	`key` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `scan_ledger` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`message_id` text,
	`outcome` text NOT NULL,
	`identity_json` text DEFAULT '{}' NOT NULL,
	`subject` text DEFAULT '' NOT NULL,
	`sender` text DEFAULT '' NOT NULL,
	`batch_id` integer,
	`created_at` integer NOT NULL
);
