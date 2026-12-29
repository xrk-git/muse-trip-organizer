ALTER TABLE `trips` ADD COLUMN `status` text DEFAULT 'auto' NOT NULL;
--> statement-breakpoint
ALTER TABLE `trips` ADD COLUMN `origin` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `trips` ADD COLUMN `destinations_json` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `trips` ADD COLUMN `party_size` integer DEFAULT 2 NOT NULL;
--> statement-breakpoint
ALTER TABLE `trips` ADD COLUMN `budget_text` text;
--> statement-breakpoint
ALTER TABLE `trips` ADD COLUMN `transport_pref` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `segments` ADD COLUMN `is_plan` integer DEFAULT false NOT NULL;
