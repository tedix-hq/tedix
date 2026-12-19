import { CURATED_MEMORY_PREFIX } from "./workspace-memory-policy";

export const CURATED_KEYS = `${CURATED_MEMORY_PREFIX}*`;

export const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS workspace_memory_revisions (
	revision_id TEXT PRIMARY KEY,
	key TEXT NOT NULL,
	revision INTEGER NOT NULL,
	review TEXT NOT NULL,
	record TEXT NOT NULL,
	UNIQUE(key, revision)
);
CREATE INDEX IF NOT EXISTS workspace_memory_review ON workspace_memory_revisions(key, review, revision);
CREATE INDEX IF NOT EXISTS workspace_memory_curated_date
	ON workspace_memory_revisions(json_extract(record, '$.value.ownerId'), json_extract(record, '$.writtenAt') DESC)
	WHERE key GLOB '${CURATED_KEYS}';
CREATE INDEX IF NOT EXISTS workspace_memory_curated_source
	ON workspace_memory_revisions(json_extract(record, '$.value.ownerId'), json_extract(record, '$.value.sourceId'))
	WHERE key GLOB '${CURATED_KEYS}';
`;
