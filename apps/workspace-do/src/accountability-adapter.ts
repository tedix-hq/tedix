import { chainHash, recordDigest } from "@tedix/agent-governance/seal";
import {
	type AccountabilityAdapter,
	CHANGE_RECORD_SCHEMA_VERSION,
	type ChangeEnvironment,
	type ChangeRecord,
	type ChangeRecordInput,
	type LedgerQuery,
} from "@tedix/agent-governance/types";
import type { WorkspaceStorage } from "./runtime";

export const LEDGER_SCHEMA = `
CREATE TABLE IF NOT EXISTS change_records (
	sequence INTEGER PRIMARY KEY AUTOINCREMENT,
	id TEXT NOT NULL UNIQUE,
	recorded_at TEXT NOT NULL,
	resource TEXT NOT NULL,
	operation TEXT NOT NULL,
	actor_id TEXT NOT NULL,
	outcome TEXT NOT NULL,
	record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS change_records_resource ON change_records(resource, sequence);
CREATE TABLE IF NOT EXISTS approval_receipts (
	request_id TEXT PRIMARY KEY,
	state TEXT NOT NULL,
	resource TEXT NOT NULL,
	operation TEXT NOT NULL,
	args_hash TEXT NOT NULL,
	consumed INTEGER NOT NULL DEFAULT 0,
	decided_by TEXT,
	decided_at TEXT
);
CREATE INDEX IF NOT EXISTS approval_receipts_call ON approval_receipts(resource, operation, args_hash);
`;

export interface ChangeRecordQuery extends LedgerQuery {
	from?: string;
	until?: string;
}

const LEDGER_PAGE_LIMIT = 1_000;
const LEDGER_EXPORT_LIMIT = 10_000;

interface LedgerRow {
	sequence: number;
	id: string;
	recorded_at: string;
	record: string;
	record_digest: string | null;
	chain_hash: string | null;
}

/** A record as `list` returns it: content plus the seal fields. */
export type SealedChangeRecord = ChangeRecord & {
	recordDigest: string | null;
	chainHash: string | null;
};

function sealedRecord(row: LedgerRow): SealedChangeRecord {
	return {
		...(JSON.parse(row.record) as ChangeRecord),
		recordDigest: row.record_digest,
		chainHash: row.chain_hash,
	};
}

/**
 * The workspace's change ledger. Records use the same contract and the same
 * digest and chain hash as the gateway ledger (`@tedix/agent-governance/seal`),
 * so an export verifies with `verifyChain`. A workspace object has one
 * writer, so each record is chained as it is appended; there are no
 * checkpoints here (`verifyChain` reports the records as uncheckpointed).
 * Records written before chaining existed are chained, oldest first, by the
 * next append.
 */
export class SqlAccountabilityAdapter implements AccountabilityAdapter {
	#tail: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly storage: WorkspaceStorage,
		private readonly environment: ChangeEnvironment = {},
	) {
		storage.run(LEDGER_SCHEMA);
		const columns = new Set(
			storage
				.exec<{ name: string }>("PRAGMA table_info(change_records)")
				.map((column) => column.name),
		);
		if (!columns.has("record_digest"))
			storage.run("ALTER TABLE change_records ADD COLUMN record_digest TEXT");
		if (!columns.has("chain_hash"))
			storage.run("ALTER TABLE change_records ADD COLUMN chain_hash TEXT");
	}

	/** Appends run one at a time: each record chains to the one before it. */
	append(input: ChangeRecordInput): Promise<ChangeRecord> {
		const next = this.#tail.then(() => this.#append(input));
		this.#tail = next.catch(() => undefined);
		return next;
	}

	/** Chain every record not chained yet, in sequence order. */
	async #sealBacklog(): Promise<void> {
		const [last] = this.storage.exec<{ chain_hash: string }>(
			"SELECT chain_hash FROM change_records WHERE chain_hash IS NOT NULL ORDER BY sequence DESC LIMIT 1",
		);
		let previous = last?.chain_hash ?? null;
		const rows = this.storage.exec<LedgerRow>(
			"SELECT sequence, id, recorded_at, record, record_digest, chain_hash FROM change_records WHERE chain_hash IS NULL ORDER BY sequence ASC",
		);
		for (const row of rows) {
			const digest = await recordDigest(
				JSON.parse(row.record) as Record<string, unknown>,
			);
			const link = await chainHash(previous, row.sequence, digest);
			this.storage.run(
				"UPDATE change_records SET record_digest = ?, chain_hash = ? WHERE sequence = ? AND chain_hash IS NULL",
				digest,
				link,
				row.sequence,
			);
			previous = link;
		}
	}

	async #append(input: ChangeRecordInput): Promise<ChangeRecord> {
		const id = crypto.randomUUID();
		const recordedAt = new Date().toISOString();
		const environment = { ...this.environment, ...input.environment };
		const partial = {
			schemaVersion: CHANGE_RECORD_SCHEMA_VERSION,
			...input,
			...(Object.keys(environment).length ? { environment } : {}),
			id,
			recordedAt,
		};
		const [row] = this.storage.exec<LedgerRow>(
			"INSERT INTO change_records (id, recorded_at, resource, operation, actor_id, outcome, record) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING sequence, id, recorded_at, record",
			id,
			recordedAt,
			input.resource,
			input.operation,
			input.actor.id,
			input.outcome,
			JSON.stringify(partial),
		);
		if (!row) throw new Error("change record insert returned no row");
		const record: ChangeRecord = { ...partial, sequence: row.sequence };
		this.storage.run(
			"UPDATE change_records SET record = ? WHERE sequence = ?",
			JSON.stringify(record),
			row.sequence,
		);
		await this.#sealBacklog();
		return record;
	}

	async list(query: ChangeRecordQuery = {}): Promise<SealedChangeRecord[]> {
		const conditions: string[] = [];
		const params: unknown[] = [];
		if (query.from !== undefined) {
			conditions.push("recorded_at >= ?");
			params.push(query.from);
		}
		if (query.until !== undefined) {
			conditions.push("recorded_at < ?");
			params.push(query.until);
		}
		if (query.resource) {
			conditions.push("resource = ?");
			params.push(query.resource);
		}
		if (query.actorId) {
			conditions.push("actor_id = ?");
			params.push(query.actorId);
		}
		if (query.afterSequence !== undefined) {
			conditions.push("sequence > ?");
			params.push(query.afterSequence);
		}
		const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
		const limit = Math.min(Math.max(query.limit ?? 100, 1), LEDGER_PAGE_LIMIT);
		return this.storage
			.exec<LedgerRow>(
				`SELECT sequence, id, recorded_at, record, record_digest, chain_hash FROM change_records ${where} ORDER BY sequence ASC LIMIT ?`,
				...params,
				limit,
			)
			.map(sealedRecord);
	}

	countRange(from: string, until: string): number {
		return this.storage.exec<{ count: number }>(
			"SELECT COUNT(*) AS count FROM change_records WHERE recorded_at >= ? AND recorded_at < ?",
			from,
			until,
		)[0]!.count;
	}

	async get(id: string): Promise<SealedChangeRecord | null> {
		const [row] = this.storage.exec<LedgerRow>(
			"SELECT sequence, id, recorded_at, record, record_digest, chain_hash FROM change_records WHERE id = ?",
			id,
		);
		return row ? sealedRecord(row) : null;
	}

	async export() {
		const exportedAt = new Date().toISOString();
		const records: SealedChangeRecord[] = [];
		let afterSequence: number | undefined;
		while (records.length < LEDGER_EXPORT_LIMIT) {
			const limit = Math.min(
				LEDGER_PAGE_LIMIT,
				LEDGER_EXPORT_LIMIT - records.length,
			);
			const page = await this.list({ afterSequence, limit });
			records.push(...page);
			if (page.length < limit) return { exportedAt, records, truncated: false };
			afterSequence = page.at(-1)!.sequence;
		}

		return {
			exportedAt,
			records,
			truncated: true,
			lastSequence: afterSequence,
		};
	}
}
