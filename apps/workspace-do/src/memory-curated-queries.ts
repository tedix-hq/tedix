import type { MemoryRevision } from "@tedix/agent-governance/types";
import { CURATED_KEYS } from "./memory-schema";
import type { WorkspaceStorage } from "./runtime";
import {
	CHAT_LESSON_PREFIX,
	CURATED_TOPIC_CEILING,
	curatedValue,
} from "./workspace-memory-policy";

interface RevisionRow {
	record: string;
}

function parseRevision(row: RevisionRow): MemoryRevision {
	return JSON.parse(row.record) as MemoryRevision;
}

// Only native, approved owner proposals and their owner edits are manageable.
// The original conversation must still be readable in this workspace.
const managed = `(key GLOB '${CURATED_KEYS}' OR (
 key GLOB '${CHAT_LESSON_PREFIX}*' AND review = 'approved'
 AND json_extract(record,'$.provenance.actor.kind') = 'user'
 AND json_extract(record,'$.provenance.source.surface') = 'workspace_memory_chat'
 AND coalesce(json_array_length(record,'$.provenance.importedFrom'),0) = 0
 AND EXISTS (SELECT 1 FROM turns WHERE turn_id = substr(key, ${CHAT_LESSON_PREFIX.length + 1}))
 AND ((revision = 1 AND json_type(record,'$.value.lesson') = 'text'
 AND json_extract(record,'$.reviewedBy') = json_extract(record,'$.provenance.actor.id')
 AND key = '${CHAT_LESSON_PREFIX}' || json_extract(record,'$.provenance.source.traceId'))
 OR (revision > 1 AND json_extract(record,'$.value.ownerId') = json_extract(record,'$.provenance.actor.id')
 AND json_extract(record,'$.rolledBackFrom') IS NOT NULL))
))`;
const owner =
	"coalesce(json_extract(record,'$.value.ownerId'),json_extract(record,'$.provenance.actor.id'))";

export function listCuratedHeads(storage: WorkspaceStorage) {
	return storage
		.exec<RevisionRow>(`SELECT record FROM workspace_memory_revisions AS candidate
		WHERE ${managed} AND NOT EXISTS (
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
					sql: "coalesce(json_extract(record, '$.value.sourceId'),json_extract(record,'$.provenance.source.traceId')) = ?",
					args: [scope.source],
				}
			: {
					sql: `${date} >= ? AND ${date} < ?`,
					args: [scope.since, scope.until],
				};
	return storage
		.exec<RevisionRow>(
			`SELECT record FROM workspace_memory_revisions
			WHERE ${managed} AND ${owner} = ? AND ${clauses.sql}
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
		AND ${managed} AND ${owner} = ?`,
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
		`SELECT record FROM workspace_memory_revisions WHERE key = ? AND revision = ? AND ${managed} AND ${owner} = ?`,
		revision.key,
		revision.revision - 1,
		curatedValue(revision).ownerId,
	);
	return row && parseRevision(row);
}
