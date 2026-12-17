import type { WorkspaceChangeEvent } from "@tedix/api-contract/schemas/workspace-feed";
import { searchTextOf } from "@tedix/db/queries/workspace-feed/projection";
import type { WorkspaceOutputIndexRow } from "@tedix/db/schema/workspace-feed";
import type { WorkspaceStorage } from "./runtime";

const DEFAULT_OUTPUT_LIMIT = 500;

export type FeedOwnerOutcome = "applied" | "duplicate" | "gap";

/** What one organization-level search row needs; nothing else leaves the object. */
export interface FeedOwnerOutputSummary {
	outputId: string;
	revision: number;
	revisionId: string;
	outputKind: string;
	title: string;
	status: string;
	searchText: string;
	updatedAt: string;
}

interface IndexRow extends Record<string, unknown> {
	output_id: string;
	revision: number;
	revision_id: string;
	output_kind: string;
	title: string;
	status: string;
	search_text: string;
	updated_at: string;
}

/**
 * The workspace's own feed cursor and current-output index, in its SQLite.
 * It applies change events with the same rules as the core projection
 * (`applyWorkspaceChangeEvents`): `seq <= cursor` is a duplicate, the next
 * `seq` is applied, anything later waits as a gap. Methods are synchronous so
 * the caller can wrap one call in `transactionSync`: cursor and rows commit
 * together or not at all.
 */
export class FeedOwnerStore {
	constructor(private readonly storage: WorkspaceStorage) {
		storage.run(
			`CREATE TABLE IF NOT EXISTS feed_owner_cursor (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				last_seq INTEGER NOT NULL,
				applied_at TEXT NOT NULL,
				last_event_at TEXT NOT NULL
			)`,
		);
		storage.run(
			`CREATE TABLE IF NOT EXISTS feed_owner_output_index (
				output_id TEXT NOT NULL,
				revision INTEGER NOT NULL,
				revision_id TEXT NOT NULL,
				is_current INTEGER NOT NULL,
				output_kind TEXT NOT NULL,
				title TEXT NOT NULL,
				status TEXT NOT NULL,
				search_text TEXT NOT NULL DEFAULT '',
				updated_at TEXT NOT NULL,
				PRIMARY KEY (output_id, revision)
			)`,
		);
		storage.run(
			"CREATE INDEX IF NOT EXISTS feed_owner_output_index_current_idx ON feed_owner_output_index (is_current, updated_at DESC, output_id DESC)",
		);
	}

	cursor(): number {
		const [row] = this.storage.exec<{ last_seq: number }>(
			"SELECT last_seq FROM feed_owner_cursor WHERE id = 1",
		);
		return row?.last_seq ?? 0;
	}

	/** Apply one workspace's events. The caller supplies the transaction. */
	apply(
		events: readonly WorkspaceChangeEvent[],
		appliedAt = new Date().toISOString(),
	): { outcomes: Map<number, FeedOwnerOutcome>; lastSeq: number } {
		const outcomes = new Map<number, FeedOwnerOutcome>();
		let cursor = this.cursor();
		let expected = cursor + 1;
		const run: WorkspaceChangeEvent[] = [];
		for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
			if (outcomes.has(event.seq)) continue;
			if (event.seq <= cursor || event.seq < expected) {
				outcomes.set(event.seq, "duplicate");
			} else if (event.seq === expected) {
				run.push(event);
				outcomes.set(event.seq, "applied");
				expected += 1;
			} else outcomes.set(event.seq, "gap");
		}
		for (const event of run)
			if (event.kind === "output") this.#applyOutput(event);
		const last = run.at(-1);
		if (last) {
			this.storage.run(
				`INSERT INTO feed_owner_cursor (id, last_seq, applied_at, last_event_at) VALUES (1, ?, ?, ?)
				ON CONFLICT (id) DO UPDATE SET last_seq = excluded.last_seq, applied_at = excluded.applied_at, last_event_at = excluded.last_event_at`,
				last.seq,
				appliedAt,
				last.at,
			);
			cursor = last.seq;
		}
		return { outcomes, lastSeq: cursor };
	}

	#applyOutput(event: WorkspaceChangeEvent) {
		const summary = event.summary;
		const searchText = searchTextOf(summary);
		this.storage.run(
			"UPDATE feed_owner_output_index SET is_current = 0 WHERE output_id = ? AND revision <= ? AND revision <> ?",
			event.id,
			event.revision,
			event.revision,
		);
		// Revisions can publish out of order while seq stays contiguous.
		this.storage.run(
			`INSERT INTO feed_owner_output_index (output_id, revision, revision_id, is_current, output_kind, title, status, search_text, updated_at)
			VALUES (?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM feed_owner_output_index WHERE output_id = ? AND is_current = 1 AND revision > ?) THEN 0 ELSE 1 END, ?, ?, ?, ?, ?)
			ON CONFLICT (output_id, revision) DO UPDATE SET
				revision_id = excluded.revision_id,
				is_current = excluded.is_current,
				title = CASE WHEN ? THEN excluded.title ELSE title END,
				status = CASE WHEN ? THEN excluded.status ELSE status END,
				output_kind = CASE WHEN ? THEN excluded.output_kind ELSE output_kind END,
				search_text = CASE WHEN ? THEN excluded.search_text ELSE search_text END,
				updated_at = excluded.updated_at`,
			event.id,
			event.revision,
			event.changeRecordId,
			event.id,
			event.revision,
			summary.outputKind ?? "document",
			summary.title ?? "",
			summary.status ?? "active",
			searchText ?? "",
			event.at,
			summary.title === undefined ? 0 : 1,
			summary.status === undefined ? 0 : 1,
			summary.outputKind === undefined ? 0 : 1,
			searchText === null ? 0 : 1,
		);
	}

	/** Current outputs in library order, bounded, for the organization's search rows. */
	currentOutputs(limit = DEFAULT_OUTPUT_LIMIT): FeedOwnerOutputSummary[] {
		const normalizedLimit = Number.isFinite(limit)
			? Math.min(Math.max(Math.trunc(limit), 1), 1_000)
			: DEFAULT_OUTPUT_LIMIT;
		return this.storage
			.exec<IndexRow>(
				"SELECT output_id, revision, revision_id, output_kind, title, status, search_text, updated_at FROM feed_owner_output_index WHERE is_current = 1 ORDER BY updated_at DESC, output_id DESC LIMIT ?",
				normalizedLimit,
			)
			.map((row) => ({
				outputId: row.output_id,
				revision: row.revision,
				revisionId: row.revision_id,
				outputKind: row.output_kind,
				title: row.title,
				status: row.status,
				searchText: row.search_text,
				updatedAt: row.updated_at,
			}));
	}

	/**
	 * Cursor, bounded current-output summaries and a comparison with the core
	 * index rows for the same workspace: same outputs, same order, same
	 * revision, title, status and search text.
	 */
	readout(
		startedAtSeq: number,
		coreCursor: number,
		coreRows: readonly Pick<
			WorkspaceOutputIndexRow,
			keyof FeedOwnerOutputSummary
		>[],
	): FeedOwnerReadout {
		const outputs = this.currentOutputs();
		const boundedCoreRows = coreRows.slice(0, DEFAULT_OUTPUT_LIMIT);
		const differences: string[] = [];
		const length = Math.max(outputs.length, boundedCoreRows.length);
		for (let index = 0; index < length; index += 1) {
			const own = outputs[index];
			const core = boundedCoreRows[index];
			if (
				!own ||
				!core ||
				own.outputId !== core.outputId ||
				own.revision !== core.revision ||
				own.revisionId !== core.revisionId ||
				own.title !== core.title ||
				own.status !== core.status ||
				own.outputKind !== core.outputKind ||
				own.searchText !== core.searchText ||
				own.updatedAt !== core.updatedAt
			)
				differences.push(own?.outputId ?? core?.outputId ?? String(index));
		}
		const cursor = this.cursor();
		return {
			cursor,
			resumedFrom: startedAtSeq,
			coreCursor,
			outputs,
			parity: differences.length === 0 && cursor === coreCursor,
			differences: differences.slice(0, 20),
		};
	}
}

export interface FeedOwnerReadout {
	cursor: number;
	/** The cursor this sync resumed from; 0 means a full replay. */
	resumedFrom: number;
	coreCursor: number;
	outputs: FeedOwnerOutputSummary[];
	parity: boolean;
	differences: string[];
}
