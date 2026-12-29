-- Retention: each trigger keeps at most 500 change rows per session, matching
-- MAX_PATCH_CHANGES in src/session/history.ts. Peers whose cached revision is
-- older than the retained window detect a gap and fall back to a full reload.
CREATE TABLE `session_history_change` (
	`session_id` text NOT NULL,
	`revision` integer NOT NULL,
	`table_name` text NOT NULL,
	`row_id` text NOT NULL,
	`message_id` text NOT NULL,
	`op` text NOT NULL,
	CONSTRAINT `session_history_change_pk` PRIMARY KEY(`session_id`, `revision`)
);
--> statement-breakpoint
CREATE TABLE `session_revision` (
	`session_id` text PRIMARY KEY,
	`revision` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER `session_revision_message_ai` AFTER INSERT ON `message`
BEGIN
  INSERT INTO `session_revision` (`session_id`, `revision`) VALUES (NEW.session_id, 1)
    ON CONFLICT(`session_id`) DO UPDATE SET `revision` = `revision` + 1;
  INSERT INTO `session_history_change` (`session_id`, `revision`, `table_name`, `row_id`, `message_id`, `op`)
    SELECT `session_id`, `revision`, 'message', NEW.id, NEW.id, 'upsert'
    FROM `session_revision` WHERE `session_id` = NEW.session_id;
  DELETE FROM `session_history_change` WHERE `session_id` = NEW.session_id AND `revision` <= (SELECT `revision` FROM `session_revision` WHERE `session_id` = NEW.session_id) - 500;
END;
--> statement-breakpoint
CREATE TRIGGER `session_revision_message_au` AFTER UPDATE ON `message`
BEGIN
  INSERT INTO `session_revision` (`session_id`, `revision`) VALUES (NEW.session_id, 1)
    ON CONFLICT(`session_id`) DO UPDATE SET `revision` = `revision` + 1;
  INSERT INTO `session_history_change` (`session_id`, `revision`, `table_name`, `row_id`, `message_id`, `op`)
    SELECT `session_id`, `revision`, 'message', NEW.id, NEW.id, 'upsert'
    FROM `session_revision` WHERE `session_id` = NEW.session_id;
  DELETE FROM `session_history_change` WHERE `session_id` = NEW.session_id AND `revision` <= (SELECT `revision` FROM `session_revision` WHERE `session_id` = NEW.session_id) - 500;
END;
--> statement-breakpoint
CREATE TRIGGER `session_revision_message_ad` AFTER DELETE ON `message`
BEGIN
  INSERT INTO `session_revision` (`session_id`, `revision`) VALUES (OLD.session_id, 1)
    ON CONFLICT(`session_id`) DO UPDATE SET `revision` = `revision` + 1;
  INSERT INTO `session_history_change` (`session_id`, `revision`, `table_name`, `row_id`, `message_id`, `op`)
    SELECT `session_id`, `revision`, 'message', OLD.id, OLD.id, 'delete'
    FROM `session_revision` WHERE `session_id` = OLD.session_id;
  DELETE FROM `session_history_change` WHERE `session_id` = OLD.session_id AND `revision` <= (SELECT `revision` FROM `session_revision` WHERE `session_id` = OLD.session_id) - 500;
END;
--> statement-breakpoint
CREATE TRIGGER `session_revision_part_ai` AFTER INSERT ON `part`
BEGIN
  INSERT INTO `session_revision` (`session_id`, `revision`) VALUES (NEW.session_id, 1)
    ON CONFLICT(`session_id`) DO UPDATE SET `revision` = `revision` + 1;
  INSERT INTO `session_history_change` (`session_id`, `revision`, `table_name`, `row_id`, `message_id`, `op`)
    SELECT `session_id`, `revision`, 'part', NEW.id, NEW.message_id, 'upsert'
    FROM `session_revision` WHERE `session_id` = NEW.session_id;
  DELETE FROM `session_history_change` WHERE `session_id` = NEW.session_id AND `revision` <= (SELECT `revision` FROM `session_revision` WHERE `session_id` = NEW.session_id) - 500;
END;
--> statement-breakpoint
CREATE TRIGGER `session_revision_part_au` AFTER UPDATE ON `part`
BEGIN
  INSERT INTO `session_revision` (`session_id`, `revision`) VALUES (NEW.session_id, 1)
    ON CONFLICT(`session_id`) DO UPDATE SET `revision` = `revision` + 1;
  INSERT INTO `session_history_change` (`session_id`, `revision`, `table_name`, `row_id`, `message_id`, `op`)
    SELECT `session_id`, `revision`, 'part', NEW.id, NEW.message_id, 'upsert'
    FROM `session_revision` WHERE `session_id` = NEW.session_id;
  DELETE FROM `session_history_change` WHERE `session_id` = NEW.session_id AND `revision` <= (SELECT `revision` FROM `session_revision` WHERE `session_id` = NEW.session_id) - 500;
END;
--> statement-breakpoint
CREATE TRIGGER `session_revision_part_ad` AFTER DELETE ON `part`
BEGIN
  INSERT INTO `session_revision` (`session_id`, `revision`) VALUES (OLD.session_id, 1)
    ON CONFLICT(`session_id`) DO UPDATE SET `revision` = `revision` + 1;
  INSERT INTO `session_history_change` (`session_id`, `revision`, `table_name`, `row_id`, `message_id`, `op`)
    SELECT `session_id`, `revision`, 'part', OLD.id, OLD.message_id, 'delete'
    FROM `session_revision` WHERE `session_id` = OLD.session_id;
  DELETE FROM `session_history_change` WHERE `session_id` = OLD.session_id AND `revision` <= (SELECT `revision` FROM `session_revision` WHERE `session_id` = OLD.session_id) - 500;
END;
