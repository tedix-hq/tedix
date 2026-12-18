export const MACHINE_STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS machine_tool_calls (
	id TEXT PRIMARY KEY NOT NULL,
	machine_name TEXT NOT NULL,
	tool TEXT NOT NULL,
	input TEXT NOT NULL,
	requested_by_type TEXT NOT NULL,
	requested_by_id TEXT NOT NULL,
	status TEXT NOT NULL,
	result TEXT,
	error TEXT,
	claimed_by_reporter_id TEXT,
	created_at TEXT NOT NULL,
	claimed_at TEXT,
	finished_at TEXT,
	expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS machine_tool_calls_by_machine
	ON machine_tool_calls (machine_name, status, created_at, id);
CREATE INDEX IF NOT EXISTS machine_tool_calls_by_finished
	ON machine_tool_calls (finished_at) WHERE finished_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS machine_connection_leases (
	machine_name TEXT PRIMARY KEY NOT NULL,
	epoch INTEGER NOT NULL,
	reporter_id TEXT NOT NULL,
	opened_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workstation_lease_payloads (
	lease_id TEXT PRIMARY KEY NOT NULL,
	work_item_id TEXT,
	attempt_id TEXT,
	status TEXT NOT NULL,
	payload TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS machine_state_restores (
	restore_id TEXT PRIMARY KEY NOT NULL,
	authorized_by TEXT NOT NULL,
	result TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS machine_connection_epoch_by_name ON machine_connection_leases(machine_name COLLATE NOCASE, epoch DESC);
CREATE TABLE IF NOT EXISTS workstation_lease_revisions (
	revision TEXT PRIMARY KEY NOT NULL,
	lease_id TEXT NOT NULL,
	payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workstation_revisions_by_lease ON workstation_lease_revisions(lease_id);`;
