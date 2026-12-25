import { ATTEMPT_LEASE_SCHEMA } from "./organization-attempt-lease";
import { MACHINE_STATE_SCHEMA } from "./organization-machine-schema";
import { WORK_STATE_SCHEMA } from "./organization-work-state";

export const INTERACTION_STORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS interactions (
	id TEXT PRIMARY KEY NOT NULL,
	version INTEGER NOT NULL,
	payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS responses (
	id TEXT PRIMARY KEY NOT NULL,
	interaction_id TEXT NOT NULL REFERENCES interactions(id),
	version INTEGER NOT NULL,
	responded_at TEXT NOT NULL,
	payload TEXT NOT NULL,
	delivery TEXT,
	UNIQUE (interaction_id, version)
);
CREATE INDEX IF NOT EXISTS responses_by_time
	ON responses (interaction_id, responded_at, id);
CREATE TABLE IF NOT EXISTS pending_mirrors (
	interaction_id TEXT PRIMARY KEY NOT NULL,
	response_id TEXT NOT NULL
);
${ATTEMPT_LEASE_SCHEMA}
${WORK_STATE_SCHEMA}
${MACHINE_STATE_SCHEMA}
-- Leftovers of a removed trial.
DROP INDEX IF EXISTS dispatch_shadow_due_time;
DROP INDEX IF EXISTS dispatch_shadow_reservation_pool;
DROP TABLE IF EXISTS dispatch_shadow_snapshot;
DROP TABLE IF EXISTS dispatch_shadow_work;
DROP TABLE IF EXISTS dispatch_shadow_due;
DROP TABLE IF EXISTS dispatch_shadow_pool;
DROP TABLE IF EXISTS dispatch_shadow_reservation;
`;

export function recordPendingMirror(
	sql: SqlStorage,
	interactionId: string,
	responseId: string,
) {
	sql.exec(
		"INSERT INTO pending_mirrors VALUES (?, ?)",
		interactionId,
		responseId,
	);
}
