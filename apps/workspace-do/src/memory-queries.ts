import type {
	MemoryEntry,
	MemoryRevision,
} from "@tedix/agent-governance/types";
import {
	AREA_BRIEF_KEY,
	AREA_LESSON_PREFIX,
} from "@tedix/api-contract/schemas/memory-revision";
import { CHAT_LESSON_PREFIX } from "./workspace-memory-policy";
import { CURATED_KEYS } from "./memory-schema";
import type { WorkspaceStorage } from "./runtime";

interface RevisionRow {
	record: string;
}

function parseRevision(row: RevisionRow): MemoryRevision {
	return JSON.parse(row.record) as MemoryRevision;
}

export function latestRevisionNumber(storage: WorkspaceStorage, key: string) {
	const [head] = storage.exec<{ revision: number }>(
		"SELECT COALESCE(MAX(revision), 0) AS revision FROM workspace_memory_revisions WHERE key = ?",
		key,
	);
	return head?.revision ?? 0;
}

export function hasRevisions(storage: WorkspaceStorage, key: string) {
	return (
		storage.exec(
			"SELECT revision FROM workspace_memory_revisions WHERE key = ? LIMIT 1",
			key,
		).length > 0
	);
}

export function insertRevision(
	storage: WorkspaceStorage,
	revision: MemoryRevision,
) {
	storage.run(
		"INSERT INTO workspace_memory_revisions (revision_id, key, revision, review, record) VALUES (?, ?, ?, ?, ?)",
		revision.revisionId,
		revision.key,
		revision.revision,
		revision.review,
		JSON.stringify(revision),
	);
}

export function readRevision(storage: WorkspaceStorage, revisionId: string) {
	const [row] = storage.exec<RevisionRow>(
		"SELECT record FROM workspace_memory_revisions WHERE revision_id = ?",
		revisionId,
	);
	return row && parseRevision(row);
}

export function updateRevisionReview(
	storage: WorkspaceStorage,
	revision: MemoryRevision,
) {
	storage.run(
		"UPDATE workspace_memory_revisions SET review = ?, record = ? WHERE revision_id = ?",
		revision.review,
		JSON.stringify(revision),
		revision.revisionId,
	);
}

export function readEntry(
	storage: WorkspaceStorage,
	key: string,
): MemoryEntry | null {
	const [current] = storage.exec<RevisionRow>(
		"SELECT record FROM workspace_memory_revisions WHERE key = ? ORDER BY revision DESC LIMIT 1",
		key,
	);
	if (!current) return null;
	const [approved] = storage.exec<RevisionRow>(
		"SELECT record FROM workspace_memory_revisions WHERE key = ? AND review = 'approved' ORDER BY revision DESC LIMIT 1",
		key,
	);
	return {
		key,
		current: parseRevision(current),
		...(approved ? { approved: parseRevision(approved) } : {}),
	};
}

export function listEntries(
	storage: WorkspaceStorage,
	prefix: string,
	limit: number,
): MemoryEntry[] {
	// substr preserves literal %, _ and case, unlike SQLite LIKE.
	const rows = storage.exec<{
		key: string;
		current: string;
		approved: string | null;
	}>(
		`WITH selected_keys AS (
			SELECT DISTINCT key FROM workspace_memory_revisions
			WHERE substr(key, 1, length(?)) = ? AND key NOT GLOB '${CURATED_KEYS}'
			ORDER BY key LIMIT ?
		), ranked AS (
			SELECT revisions.key, revisions.revision,
				ROW_NUMBER() OVER (PARTITION BY revisions.key ORDER BY revision DESC) AS position,
				MAX(revision) FILTER (WHERE review = 'approved')
					OVER (PARTITION BY revisions.key) AS approved_revision
			FROM selected_keys
			JOIN workspace_memory_revisions AS revisions USING (key)
		)
		SELECT ranked.key, head.record AS current, approved.record AS approved
		FROM ranked
		JOIN workspace_memory_revisions AS head
			ON head.key = ranked.key AND head.revision = ranked.revision
		LEFT JOIN workspace_memory_revisions AS approved
			ON approved.key = ranked.key AND approved.revision = ranked.approved_revision
		WHERE ranked.position = 1
		ORDER BY ranked.key`,
		prefix,
		prefix,
		limit,
	);
	return rows.map(({ key, current, approved }) => ({
		key,
		current: JSON.parse(current) as MemoryRevision,
		...(approved === null
			? {}
			: { approved: JSON.parse(approved) as MemoryRevision }),
	}));
}

export function listRevisions(storage: WorkspaceStorage, key: string) {
	return storage
		.exec<RevisionRow>(
			"SELECT record FROM workspace_memory_revisions WHERE key = ? ORDER BY revision",
			key,
		)
		.map(parseRevision);
}

export function readKeyRevision(
	storage: WorkspaceStorage,
	key: string,
	revisionId: string,
) {
	const [row] = storage.exec<RevisionRow>(
		"SELECT record FROM workspace_memory_revisions WHERE key = ? AND revision_id = ?",
		key,
		revisionId,
	);
	return row && parseRevision(row);
}

export function listRecentReviewedLessons(storage: WorkspaceStorage) {
	return storage
		.exec<RevisionRow>(
			`SELECT record FROM workspace_memory_revisions WHERE key GLOB ? AND review <> 'rejected'
			ORDER BY rowid DESC LIMIT 40`,
			`${AREA_LESSON_PREFIX}*`,
		)
		.map(parseRevision);
}

export function countApprovedKeys(storage: WorkspaceStorage) {
	const [counts] = storage.exec<{ approvedKeys: number }>(
		`SELECT COUNT(DISTINCT key) AS approvedKeys FROM workspace_memory_revisions
		WHERE review = 'approved' AND key NOT GLOB '${CURATED_KEYS}' AND key NOT GLOB '${CHAT_LESSON_PREFIX}*'`,
	);
	return counts?.approvedKeys ?? 0;
}

export function selectPendingBriefRevisions(storage: WorkspaceStorage) {
	const rows = storage.exec<RevisionRow & { total: number }>(
		`SELECT record, COUNT(*) OVER () AS total
		FROM workspace_memory_revisions AS candidate
		WHERE review = 'pending' AND (key = ? OR substr(key, 1, length(?)) = ?)
			AND NOT EXISTS (
				SELECT 1 FROM workspace_memory_revisions AS newer
				WHERE newer.key = candidate.key AND newer.revision > candidate.revision
			)
		ORDER BY (key = ?) DESC, json_extract(record, '$.writtenAt') DESC, key
		LIMIT 20`,
		AREA_BRIEF_KEY,
		AREA_LESSON_PREFIX,
		AREA_LESSON_PREFIX,
		AREA_BRIEF_KEY,
	);
	return { total: rows[0]?.total ?? 0, revisions: rows.map(parseRevision) };
}

export function readPendingHeadKey(
	storage: WorkspaceStorage,
	revisionId: string,
) {
	const [row] = storage.exec<{ key: string }>(
		`SELECT key FROM workspace_memory_revisions AS candidate
		WHERE revision_id = ? AND review = 'pending'
			AND NOT EXISTS (
				SELECT 1 FROM workspace_memory_revisions AS newer
				WHERE newer.key = candidate.key AND newer.revision > candidate.revision
			)`,
		revisionId,
	);
	return row?.key;
}
