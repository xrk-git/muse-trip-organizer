CREATE TABLE `trip_notes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`trip_id` integer NOT NULL,
	`segment_id` integer,
	`date` text,
	`text` text NOT NULL,
	`attachments_json` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL
);
