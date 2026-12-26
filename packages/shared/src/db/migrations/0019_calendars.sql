-- Calendars for CalDAV. Hand-written: seed row and triggers.
-- ID 1 is fixed (CALENDAR_DEFAULT): invitations from mail are added to it.
INSERT INTO `calendars` (`id`, `slug`, `name`, `components`, `position`, `created_at`) VALUES
  (1, 'default', 'Calendar', 'VEVENT,VTODO', 0, CAST(strftime('%s', 'now') AS INTEGER));
--> statement-breakpoint
-- Calendar objects take their revision from the global sequence, like cards
CREATE TRIGGER calendar_objects_rev_ai AFTER INSERT ON `calendar_objects` BEGIN
  UPDATE sync_state SET seq = seq + 1 WHERE id = 1;
  UPDATE `calendar_objects` SET rev = (SELECT seq FROM sync_state WHERE id = 1) WHERE id = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER calendar_objects_rev_au AFTER UPDATE ON `calendar_objects` WHEN new.rev = old.rev BEGIN
  UPDATE sync_state SET seq = seq + 1 WHERE id = 1;
  UPDATE `calendar_objects` SET rev = (SELECT seq FROM sync_state WHERE id = 1) WHERE id = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER calendar_objects_rev_ad AFTER DELETE ON `calendar_objects` BEGIN
  UPDATE sync_state SET seq = seq + 1 WHERE id = 1;
  INSERT INTO tombstones (entity, entity_id, rev, created_at) VALUES ('calendar_objects', old.calendar_id || '/' || old.resource, (SELECT seq FROM sync_state WHERE id = 1), CAST(strftime('%s', 'now') AS INTEGER));
END;
--> statement-breakpoint
-- The invitation an email carries is part of its content: clients show it,
-- and it changes when the invitation is answered
DROP TRIGGER IF EXISTS emails_rev_au;
--> statement-breakpoint
CREATE TRIGGER emails_rev_au AFTER UPDATE OF `thread_id`, `sender_id`, `message_id`, `in_reply_to`, `forwarded_message_id`, `references`, `folder`, `status`, `subject`, `headers`, `content_text`, `content_html`, `sent_at`, `received_at`, `queued_at`, `send_attempts`, `last_send_error`, `invite_uid`, `invite` ON `emails` BEGIN
  UPDATE sync_state SET seq = seq + 1 WHERE id = 1;
  UPDATE `emails` SET rev = (SELECT seq FROM sync_state WHERE id = 1) WHERE id = new.id;
END;
