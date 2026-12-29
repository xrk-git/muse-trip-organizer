CREATE TABLE `import_batches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL DEFAULT 'scan',
	`summary` text NOT NULL DEFAULT '',
	`payload` text NOT NULL DEFAULT '{}',
	`undone` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
