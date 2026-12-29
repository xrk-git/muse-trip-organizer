ALTER TABLE `guide_stops` ADD COLUMN `is_locked` integer DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE `guide_adjustments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`trip_id` integer NOT NULL,
	`guide_id` integer NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`ops_json` text DEFAULT '[]' NOT NULL,
	`snapshot_json` text DEFAULT '{}' NOT NULL,
	`undone` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL
);
