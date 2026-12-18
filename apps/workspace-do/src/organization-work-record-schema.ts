export const WORK_RECORD_SCHEMA = `
CREATE TABLE IF NOT EXISTS work_records (
	id TEXT PRIMARY KEY NOT NULL,
	created_at TEXT NOT NULL,
	version INTEGER NOT NULL,
	payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_record_comments (
	id TEXT PRIMARY KEY NOT NULL,
	work_item_id TEXT NOT NULL,
	created_at TEXT NOT NULL,
	payload TEXT NOT NULL,
	removed_at TEXT
);
CREATE INDEX IF NOT EXISTS work_record_comments_by_item
	ON work_record_comments (work_item_id, created_at, id);
CREATE TABLE IF NOT EXISTS work_record_wakes (
	id TEXT PRIMARY KEY NOT NULL,
	work_item_id TEXT NOT NULL,
	source_kind TEXT NOT NULL,
	source_id TEXT NOT NULL,
	due_at TEXT NOT NULL,
	completed_at TEXT
);
CREATE INDEX IF NOT EXISTS work_record_wakes_by_item
	ON work_record_wakes (work_item_id, id);
CREATE TABLE IF NOT EXISTS work_record_relations (
	id TEXT PRIMARY KEY NOT NULL,
	from_work_item_id TEXT NOT NULL,
	to_work_item_id TEXT NOT NULL,
	relation_type TEXT NOT NULL,
	created_at TEXT NOT NULL,
	payload TEXT NOT NULL,
	blocking INTEGER NOT NULL,
	copied_at TEXT NOT NULL,
	removed_at TEXT
);
CREATE INDEX IF NOT EXISTS work_record_relations_from
	ON work_record_relations (from_work_item_id, id);
CREATE INDEX IF NOT EXISTS work_record_relations_to
	ON work_record_relations (to_work_item_id, id);
CREATE TABLE IF NOT EXISTS work_record_sources (
	id TEXT PRIMARY KEY NOT NULL,
	work_item_id TEXT NOT NULL,
	provider TEXT NOT NULL,
	external_id TEXT NOT NULL,
	created_at TEXT NOT NULL,
	payload TEXT NOT NULL,
	copied_at TEXT NOT NULL,
	removed_at TEXT
);
CREATE INDEX IF NOT EXISTS work_record_sources_by_item
	ON work_record_sources (work_item_id, id);
CREATE TABLE IF NOT EXISTS work_record_restores (
	restore_id TEXT PRIMARY KEY NOT NULL,
	authorized_by TEXT NOT NULL,
	result TEXT NOT NULL
);
`;
