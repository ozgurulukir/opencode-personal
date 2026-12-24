CREATE INDEX `workspace_project_idx` ON `workspace` (`project_id`);--> statement-breakpoint
CREATE INDEX `session_time_updated_idx` ON `session` (`time_updated`,`id`);--> statement-breakpoint
CREATE INDEX `event_aggregate_seq_idx` ON `event` (`aggregate_id`,`seq`);
