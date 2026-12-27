-- Existing and new links remain shortcut-only until explicitly approved.
ALTER TABLE `admin_workbench_links`
  ADD COLUMN `sso_grant_id` CHAR(36) NULL,
  ADD COLUMN `ticket_hash` CHAR(64) NULL,
  ADD COLUMN `ticket_expires_at` DATETIME(3) NULL,
  ADD COLUMN `session_id` CHAR(36) NULL,
  ADD UNIQUE INDEX `workbench_ticket_hash` (`ticket_hash`);
