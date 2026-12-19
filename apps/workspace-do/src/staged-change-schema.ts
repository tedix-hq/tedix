export const STAGED_SCHEMA = `
CREATE TABLE IF NOT EXISTS staged_changes (
	approval_id TEXT PRIMARY KEY,
	conversation_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	target_id TEXT NOT NULL,
	creates INTEGER NOT NULL DEFAULT 0,
	title TEXT NOT NULL,
	base_revision INTEGER,
	edits INTEGER NOT NULL DEFAULT 1,
	state TEXT NOT NULL,
	depends_on TEXT,
	result_id TEXT,
	staged_at TEXT NOT NULL,
	expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS staged_changes_target ON staged_changes(conversation_id, target_id);
`;

/** A staged change nobody decided expires this long after its last edit. */
export const STAGED_TTL_MS = 24 * 60 * 60_000;

/** Ids of what a staged change creates; they exist only in this conversation. */
export const STAGED_OUTPUT_PREFIX = "staged-output-";
export const STAGED_WORK_PREFIX = "staged-work-";
