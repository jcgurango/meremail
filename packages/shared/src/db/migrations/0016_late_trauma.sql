CREATE TABLE `address_books` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `address_books_slug_unique` ON `address_books` (`slug`);--> statement-breakpoint
CREATE TABLE `cards` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`address_book_id` integer NOT NULL,
	`resource` text NOT NULL,
	`uid` text NOT NULL,
	`vcard` text NOT NULL,
	`etag` text NOT NULL,
	`fn` text,
	`rev` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`address_book_id`) REFERENCES `address_books`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_cards_book_resource` ON `cards` (`address_book_id`,`resource`);--> statement-breakpoint
CREATE INDEX `idx_cards_book_uid` ON `cards` (`address_book_id`,`uid`);--> statement-breakpoint
CREATE INDEX `idx_cards_rev` ON `cards` (`rev`);--> statement-breakpoint
ALTER TABLE `contacts` ADD `card_id` integer REFERENCES cards(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `contacts` ADD `hidden_from_address_book` integer DEFAULT false NOT NULL;