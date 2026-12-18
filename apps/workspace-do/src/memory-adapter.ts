import { hashValue } from "@tedix/agent-governance/hash";
import {
	AREA_BRIEF_KEY,
	AREA_LESSON_PREFIX,
	type WorkspaceBrief,
} from "@tedix/api-contract/schemas/memory-revision";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	Actor,
	MemoryAdapter,
	MemoryEntry,
	MemoryProvenance,
	MemoryRevision,
	MemoryWriteInput,
} from "@tedix/agent-governance/types";
import type { WorkspaceStorage } from "./runtime";
import { linkWorkspaceMemoryChangeRecord } from "@tedix/db/queries/durable-sqlite/workspace-memory";

interface RevisionRow {
	record: string;
}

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
`;

/** Workspace-local revisions; graph memory retains its separate owner storage. */
export class SqlMemoryAdapter implements MemoryAdapter {
	constructor(private readonly storage: WorkspaceStorage) {
		storage.run(MEMORY_SCHEMA);
	}

	private append(
		input: MemoryWriteInput,
		rolledBackFrom?: string,
	): Promise<MemoryRevision>;
	private append(
		input: MemoryWriteInput,
		rolledBackFrom: undefined,
		onlyFirst: true,
	): Promise<MemoryRevision | null>;
	private async append(
		input: MemoryWriteInput,
		rolledBackFrom?: string,
		onlyFirst?: boolean,
	): Promise<MemoryRevision | null> {
		if (typeof input.key !== "string" || !input.key.trim())
			throw new Error("Memory key must be nonempty");
		// Snapshot before hashing: a caller cannot change the persisted value during the await.
		const encoded = JSON.stringify(input);
		const snapshot = JSON.parse(encoded) as MemoryWriteInput;
		if (!("value" in snapshot)) throw new Error("Memory value must be JSON");
		const hash = await hashValue(snapshot.value);
		const [head] = this.storage.exec<{ revision: number }>(
			"SELECT COALESCE(MAX(revision), 0) AS revision FROM workspace_memory_revisions WHERE key = ?",
			snapshot.key,
		);
		if (onlyFirst && head?.revision) return null;
		const revision: MemoryRevision = {
			...snapshot,
			revisionId: crypto.randomUUID(),
			key: snapshot.key,
			revision: (head?.revision ?? 0) + 1,
			value: snapshot.value,
			hash,
			writtenAt: snapshot.writtenAt ?? new Date().toISOString(),
			provenance: snapshot.provenance,
			review: snapshot.review ?? "pending",
			...(rolledBackFrom ? { rolledBackFrom } : {}),
		};
		// No await between allocating the revision and inserting it.
		this.insert(revision);
		return revision;
	}

	private insert(revision: MemoryRevision): void {
		this.storage.run(
			"INSERT INTO workspace_memory_revisions (revision_id, key, revision, review, record) VALUES (?, ?, ?, ?, ?)",
			revision.revisionId,
			revision.key,
			revision.revision,
			revision.review,
			JSON.stringify(revision),
		);
	}

	/** Called inside the workspace object's storage transaction. */
	importRevisions(revisions: MemoryRevision[]): { conflict: string | null } {
		for (const key of new Set(revisions.map((revision) => revision.key))) {
			const [existing] = this.storage.exec<{ revision: number }>(
				"SELECT revision FROM workspace_memory_revisions WHERE key = ? LIMIT 1",
				key,
			);
			if (existing) return { conflict: key };
		}
		for (const revision of revisions) this.insert(revision);
		return { conflict: null };
	}

	write(input: MemoryWriteInput): Promise<MemoryRevision> {
		return this.append(input);
	}

	writeFirstProposal(input: Omit<MemoryWriteInput, "review">) {
		return this.append({ ...input, review: "pending" }, undefined, true);
	}

	async brief(): Promise<WorkspaceBrief> {
		const [counts] = this.storage.exec<{ approvedKeys: number }>(
			"SELECT COUNT(DISTINCT key) AS approvedKeys FROM workspace_memory_revisions WHERE review = 'approved'",
		);
		const pending = this.storage.exec<RevisionRow & { total: number }>(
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
		const project = (revision: MemoryRevision) => ({
			key: revision.key,
			revisionId: revision.revisionId,
			revision: revision.revision,
			value: revision.value as JsonValue,
			writtenAt: revision.writtenAt,
			reviewedAt: revision.reviewedAt,
			source: revision.provenance.source.surface,
		});
		const approved = (await this.read(AREA_BRIEF_KEY))?.approved;
		return {
			approvedBrief: approved ? project(approved) : null,
			approvedKeys: counts?.approvedKeys ?? 0,
			pendingCount: pending[0]?.total ?? 0,
			pending: pending.map((row) => project(JSON.parse(row.record))),
		};
	}

	async reviewBrief(
		revisionId: string,
		decision: "approve" | "reject",
		reviewer: Actor,
	) {
		const [row] = this.storage.exec<{ key: string }>(
			`SELECT key FROM workspace_memory_revisions AS candidate
			WHERE revision_id = ? AND review = 'pending'
				AND NOT EXISTS (
					SELECT 1 FROM workspace_memory_revisions AS newer
					WHERE newer.key = candidate.key AND newer.revision > candidate.revision
				)`,
			revisionId,
		);
		if (
			!row ||
			(row.key !== AREA_BRIEF_KEY && !row.key.startsWith(AREA_LESSON_PREFIX))
		)
			return { reviewed: false };
		await this.review(revisionId, decision, reviewer);
		return { reviewed: true };
	}

	async read(key: string): Promise<MemoryEntry | null> {
		const [current] = this.storage.exec<RevisionRow>(
			"SELECT record FROM workspace_memory_revisions WHERE key = ? ORDER BY revision DESC LIMIT 1",
			key,
		);
		if (!current) return null;
		const [approved] = this.storage.exec<RevisionRow>(
			"SELECT record FROM workspace_memory_revisions WHERE key = ? AND review = 'approved' ORDER BY revision DESC LIMIT 1",
			key,
		);
		return {
			key,
			current: JSON.parse(current.record) as MemoryRevision,
			...(approved
				? { approved: JSON.parse(approved.record) as MemoryRevision }
				: {}),
		};
	}

	// SQLite's LIMIT -1 preserves the full list for callers such as memory export.
	async list(prefix = "", limit = -1): Promise<MemoryEntry[]> {
		// substr preserves literal %, _ and case, unlike SQLite LIKE.
		const rows = this.storage.exec<{
			key: string;
			current: string;
			approved: string | null;
		}>(
			`WITH selected_keys AS (
				SELECT DISTINCT key FROM workspace_memory_revisions
				WHERE substr(key, 1, length(?)) = ?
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

	async history(key: string): Promise<MemoryRevision[]> {
		return this.storage
			.exec<RevisionRow>(
				"SELECT record FROM workspace_memory_revisions WHERE key = ? ORDER BY revision",
				key,
			)
			.map((row) => JSON.parse(row.record) as MemoryRevision);
	}

	recordChange(revision: MemoryRevision, changeRecordId: string): void {
		linkWorkspaceMemoryChangeRecord(
			this.storage,
			revision.revisionId,
			changeRecordId,
		);
		revision.provenance.changeRecordId = changeRecordId;
	}

	async review(
		revisionId: string,
		decision: "approve" | "reject",
		reviewer: Actor,
		note?: string,
	): Promise<MemoryRevision> {
		const [row] = this.storage.exec<RevisionRow>(
			"SELECT record FROM workspace_memory_revisions WHERE revision_id = ?",
			revisionId,
		);
		if (!row) throw new Error(`Unknown memory revision ${revisionId}`);
		const revision = JSON.parse(row.record) as MemoryRevision;
		if (revision.review !== "pending")
			throw new Error(`Revision ${revisionId} was already ${revision.review}`);
		revision.review = decision === "approve" ? "approved" : "rejected";
		revision.reviewedBy = reviewer.id;
		revision.reviewedAt = new Date().toISOString();
		if (note) revision.reviewNote = note;
		this.storage.run(
			"UPDATE workspace_memory_revisions SET review = ?, record = ? WHERE revision_id = ?",
			revision.review,
			JSON.stringify(revision),
			revisionId,
		);
		return revision;
	}

	async rollback(
		key: string,
		toRevisionId: string,
		provenance: MemoryProvenance,
	): Promise<MemoryRevision> {
		const [row] = this.storage.exec<RevisionRow>(
			"SELECT record FROM workspace_memory_revisions WHERE key = ? AND revision_id = ?",
			key,
			toRevisionId,
		);
		if (!row)
			throw new Error(`Revision ${toRevisionId} is not a revision of ${key}`);
		const target = JSON.parse(row.record) as MemoryRevision;
		return this.append(
			{
				key,
				value: target.value,
				provenance,
				review: target.review === "approved" ? "approved" : "pending",
			},
			toRevisionId,
		);
	}
}
