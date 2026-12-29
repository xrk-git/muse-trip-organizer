CREATE TABLE `guide_prefs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`trip_id` integer NOT NULL,
	`party_size` integer DEFAULT 2 NOT NULL,
	`has_kids` integer DEFAULT false NOT NULL,
	`has_elders` integer DEFAULT false NOT NULL,
	`transport` text NOT NULL,
	`pace` text DEFAULT 'moderate' NOT NULL,
	`interests_json` text DEFAULT '[]' NOT NULL,
	`local_food` integer DEFAULT true NOT NULL,
	`diet_notes` text DEFAULT '' NOT NULL,
	`budget_tier` text DEFAULT 'mid' NOT NULL,
	`must_visit` text DEFAULT '' NOT NULL,
	`avoid_text` text DEFAULT '' NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `guide_prefs_trip_id_unique` ON `guide_prefs` (`trip_id`);
--> statement-breakpoint
CREATE TABLE `guides` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`trip_id` integer NOT NULL,
	`status` text DEFAULT 'generating' NOT NULL,
	`status_note` text DEFAULT '' NOT NULL,
	`generated_at` integer,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `guides_trip_id_unique` ON `guides` (`trip_id`);
--> statement-breakpoint
CREATE TABLE `guide_days` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guide_id` integer NOT NULL,
	`trip_id` integer NOT NULL,
	`date` text NOT NULL,
	`date_label` text DEFAULT '' NOT NULL,
	`city_label` text DEFAULT '' NOT NULL,
	`theme` text DEFAULT '' NOT NULL,
	`weather_note` text,
	`sort_order` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `guide_stops` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`day_id` integer NOT NULL,
	`trip_id` integer NOT NULL,
	`slot` text NOT NULL,
	`kind` text NOT NULL,
	`is_alt` integer DEFAULT false NOT NULL,
	`name` text NOT NULL,
	`name_zh` text DEFAULT '' NOT NULL,
	`highlight` text DEFAULT '' NOT NULL,
	`stay_label` text DEFAULT '' NOT NULL,
	`travel_from_prev` text DEFAULT '' NOT NULL,
	`rating` real,
	`rating_count` integer,
	`price_text` text,
	`signature` text DEFAULT '' NOT NULL,
	`needs_reservation` integer,
	`address` text,
	`locality` text DEFAULT '' NOT NULL,
	`lat` real,
	`lng` real,
	`place_id` text,
	`image_blob_key` text,
	`image_content_type` text,
	`sort_order` integer DEFAULT 0 NOT NULL
);
