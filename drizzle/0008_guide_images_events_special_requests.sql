ALTER TABLE `guide_prefs` ADD COLUMN `special_requests` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `guide_stops` ADD COLUMN `image_source` text DEFAULT 'none' NOT NULL;
--> statement-breakpoint
ALTER TABLE `guide_stops` ADD COLUMN `is_featured` integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `guide_stops` ADD COLUMN `event_start_date` text;
--> statement-breakpoint
ALTER TABLE `guide_stops` ADD COLUMN `event_end_date` text;
--> statement-breakpoint
ALTER TABLE `guide_stops` ADD COLUMN `event_source_url` text;
--> statement-breakpoint
UPDATE `guide_stops` SET `image_source` = 'real' WHERE `image_blob_key` IS NOT NULL;
