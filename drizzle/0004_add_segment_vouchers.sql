CREATE TABLE `segment_vouchers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`segment_id` integer NOT NULL,
	`blob_key` text,
	`asset_key` text,
	`content_type` text DEFAULT 'image/jpeg' NOT NULL,
	`label` text DEFAULT '' NOT NULL,
	`source` text DEFAULT 'upload' NOT NULL,
	`size_bytes` integer,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
