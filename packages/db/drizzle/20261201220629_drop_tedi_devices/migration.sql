-- tedix: destructive-reviewed Work-Item: b024a59f-2a21-4887-9554-57206edb9a38
-- The audited table was empty and the device routes cannot enroll a device.
-- The guard aborts the D1 migration if any rows have appeared since the audit.
CREATE TABLE `_tedi_devices_drop_guard` (
	`empty` INTEGER NOT NULL CHECK (`empty` = 1)
);--> statement-breakpoint
INSERT INTO `_tedi_devices_drop_guard` (`empty`)
SELECT NOT EXISTS (SELECT 1 FROM `tedi_devices`);--> statement-breakpoint
DROP TABLE `tedi_devices`;--> statement-breakpoint
DROP TABLE `_tedi_devices_drop_guard`;
