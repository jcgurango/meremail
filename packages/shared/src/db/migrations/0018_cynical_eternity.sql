CREATE TABLE `calendar_objects` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`calendar_id` integer NOT NULL,
	`resource` text NOT NULL,
	`uid` text NOT NULL,
	`ical` text NOT NULL,
	`etag` text NOT NULL,
	`component` text NOT NULL,
	`first_start` integer,
	`last_end` integer,
	`rev` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`calendar_id`) REFERENCES `calendars`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_calendar_objects_resource` ON `calendar_objects` (`calendar_id`,`resource`);--> statement-breakpoint
CREATE INDEX `idx_calendar_objects_uid` ON `calendar_objects` (`uid`);--> statement-breakpoint
CREATE INDEX `idx_calendar_objects_rev` ON `calendar_objects` (`rev`);--> statement-breakpoint
CREATE TABLE `calendars` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`color` text,
	`position` integer DEFAULT 0 NOT NULL,
	`timezone` text,
	`components` text DEFAULT 'VEVENT,VTODO' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendars_slug_unique` ON `calendars` (`slug`);--> statement-breakpoint
CREATE TABLE `scheduling_outbox` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`method` text NOT NULL,
	`sender_email` text NOT NULL,
	`sender_name` text,
	`recipient_email` text NOT NULL,
	`recipient_name` text,
	`subject` text NOT NULL,
	`body` text NOT NULL,
	`ical` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`next_attempt_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `emails` ADD `invite_uid` text;--> statement-breakpoint
ALTER TABLE `emails` ADD `invite` text;--> statement-breakpoint
CREATE INDEX `idx_emails_invite_uid` ON `emails` (`invite_uid`);