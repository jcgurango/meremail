-- Address books for CardDAV. Hand-written: seed rows and triggers.
-- IDs 1 and 2 are fixed (ADDRESS_BOOK_DEFAULT, ADDRESS_BOOK_EMAIL).
INSERT INTO `address_books` (`id`, `slug`, `name`, `description`, `created_at`) VALUES
  (1, 'default', 'Default', NULL, CAST(strftime('%s', 'now') AS INTEGER)),
  (2, 'email-contacts', 'Email Contacts', 'Everyone you have exchanged mail with', CAST(strftime('%s', 'now') AS INTEGER));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_contacts_card` ON `contacts` (`card_id`);
--> statement-breakpoint
-- Cards take their revision from the same global sequence as mail, so a
-- CardDAV sync token is just a point in that sequence.
CREATE TRIGGER cards_rev_ai AFTER INSERT ON `cards` BEGIN
  UPDATE sync_state SET seq = seq + 1 WHERE id = 1;
  UPDATE `cards` SET rev = (SELECT seq FROM sync_state WHERE id = 1) WHERE id = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER cards_rev_au AFTER UPDATE ON `cards` WHEN new.rev = old.rev BEGIN
  UPDATE sync_state SET seq = seq + 1 WHERE id = 1;
  UPDATE `cards` SET rev = (SELECT seq FROM sync_state WHERE id = 1) WHERE id = new.id;
END;
--> statement-breakpoint
-- The tombstone names the card by address book and resource, which is how
-- CardDAV clients know it
CREATE TRIGGER cards_rev_ad AFTER DELETE ON `cards` BEGIN
  UPDATE sync_state SET seq = seq + 1 WHERE id = 1;
  INSERT INTO tombstones (entity, entity_id, rev, created_at) VALUES ('cards', old.address_book_id || '/' || old.resource, (SELECT seq FROM sync_state WHERE id = 1), CAST(strftime('%s', 'now') AS INTEGER));
END;
