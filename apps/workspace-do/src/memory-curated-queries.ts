import type { MemoryRevision } from "@tedix/agent-governance/types";
import { CURATED_KEYS } from "./memory-schema";
import type { WorkspaceStorage } from "./runtime";
import { CURATED_TOPIC_CEILING } from "./workspace-memory-policy";

interface RevisionRow {
	record: string;
}

function parseRevision(row: RevisionRow): MemoryRevision {
	return JSON.parse(row.record) as MemoryRevision;
}

export function listCuratedHeads(storage: WorkspaceStorage) {
	return storage
		.exec<RevisionRow>(`SELECT record FROM workspace_memory_revisions AS candidate
		WHERE key GLOB '${CURATED_KEYS}' AND NOT EXISTS (
			SELECT 1 FROM workspace_memory_revisions AS newer
			WHERE newer.key = candidate.key AND newer.revision > candidate.revision
		)
		LIMIT ${CURATED_TOPIC_CEILING}`)
		.map(parseRevision);
}

export function listCuratedHistory(
	storage: WorkspaceStorage,
	ownerId: string,
	scope: { since: string; until: string } | { source: string },
	limit: number,
) {
	const date = "json_extract(record, '$.writtenAt')";
	const clauses =
		"source" in scope
			? {
					sql: "json_extract(record, '$.value.sourceId') = ?",
					args: [scope.source],
				}
			: {
					sql: `${date} >= ? AND ${date} < ?`,
					args: [scope.since, scope.until],
				};
	return storage
		.exec<RevisionRow>(
			`SELECT record FROM workspace_memory_revisions
			WHERE key GLOB '${CURATED_KEYS}' AND json_extract(record, '$.value.ownerId') = ? AND ${clauses.sql}
			ORDER BY ${date} DESC, revision DESC LIMIT ?`,
			ownerId,
			...clauses.args,
			limit,
		)
		.map(parseRevision);
}

export function hasCuratedSource(
	storage: WorkspaceStorage,
	ownerId: string,
	sourceId: string,
) {
	return (
		storage.exec(
			`SELECT 1 FROM workspace_memory_revisions WHERE key GLOB '${CURATED_KEYS}'
			AND json_extract(record, '$.value.ownerId') = ?
			AND json_extract(record, '$.value.sourceId') = ? LIMIT 1`,
			ownerId,
			sourceId,
		).length > 0
	);
}

export function readCuratedRevision(
	storage: WorkspaceStorage,
	ownerId: string,
	revisionId: string,
) {
	const [row] = storage.exec<RevisionRow>(
		`SELECT record FROM workspace_memory_revisions WHERE revision_id = ?
		AND key GLOB '${CURATED_KEYS}' AND json_extract(record, '$.value.ownerId') = ?`,
		revisionId,
		ownerId,
	);
	return row && parseRevision(row);
}

export function readPreviousRevision(
	storage: WorkspaceStorage,
	revision: MemoryRevision,
) {
	const [row] = storage.exec<RevisionRow>(
		"SELECT record FROM workspace_memory_revisions WHERE key = ? AND revision = ?",
		revision.key,
		revision.revision - 1,
	);
	return row && parseRevision(row);
}
