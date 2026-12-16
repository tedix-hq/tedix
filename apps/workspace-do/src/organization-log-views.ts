import type {
	CheckpointInput,
	DsseEnvelope,
} from "@tedix/agent-governance/seal";
import {
	type GatewayChangeRecordInput,
	GatewayChangeRecordSchema,
} from "@tedix/api-contract/schemas/audit";
import type {
	GatewayChangeRecordCheckpointRow,
	OrganizationLogRecord,
} from "@tedix/db/queries/durable-sqlite/organization-log-rpc";

export function utcDayBounds(day: string): [string, string] {
	const start = `${day}T00:00:00.000Z`;
	return [start, new Date(Date.parse(start) + 86_400_000).toISOString()];
}

export interface RecordRow {
	sequence: number;
	id: string;
	recorded_at: string;
	record: string;
	record_digest: string;
	chain_hash: string;
	[column: string]: SqlStorageValue;
}

export interface CheckpointRow {
	id: string;
	first_sequence: number;
	last_sequence: number;
	record_count: number;
	head_chain_hash: string;
	previous_checkpoint_digest: string | null;
	previous_chain_hash: string | null;
	checkpoint_digest: string;
	sealed_at: string;
	envelope: string | null;
	key_id: string | null;
	evidence_bundle_key: string | null;
	[column: string]: SqlStorageValue;
}

export type Body = Omit<GatewayChangeRecordInput, "id" | "recordedAt">;

/** The record without seal fields, as a reader gets it and as it is digested. */
export function readerView(record: Record<string, unknown>) {
	const parsed = GatewayChangeRecordSchema.safeParse(record);
	return parsed.success ? parsed.data : record;
}

export function toRecord(row: RecordRow): OrganizationLogRecord {
	return {
		...(JSON.parse(row.record) as Body),
		id: row.id,
		sequence: row.sequence,
		recordedAt: row.recorded_at,
		recordDigest: row.record_digest,
		chainHash: row.chain_hash,
	};
}

export function toCheckpoint(
	row: CheckpointRow,
	organizationId: string,
): GatewayChangeRecordCheckpointRow {
	return {
		id: row.id,
		organizationId,
		firstSequence: row.first_sequence,
		lastSequence: row.last_sequence,
		recordCount: row.record_count,
		headChainHash: row.head_chain_hash,
		previousCheckpointDigest: row.previous_checkpoint_digest,
		previousChainHash: row.previous_chain_hash,
		checkpointDigest: row.checkpoint_digest,
		sealedAt: row.sealed_at,
		envelope: row.envelope,
		keyId: row.key_id,
		evidenceBundleKey: row.evidence_bundle_key,
	};
}

export function checkpointInput(
	checkpoint: GatewayChangeRecordCheckpointRow,
	withEnvelope: boolean,
): CheckpointInput {
	return {
		organizationId: checkpoint.organizationId,
		firstSequence: checkpoint.firstSequence,
		lastSequence: checkpoint.lastSequence,
		recordCount: checkpoint.recordCount,
		previousCheckpointDigest: checkpoint.previousCheckpointDigest,
		previousChainHash: checkpoint.previousChainHash,
		sealedAt: checkpoint.sealedAt,
		headChainHash: checkpoint.headChainHash,
		envelope:
			withEnvelope && checkpoint.envelope
				? (JSON.parse(checkpoint.envelope) as DsseEnvelope)
				: null,
	};
}

export async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return Array.from(new Uint8Array(digest), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
}

/** The record's own fields; `id`, `recordedAt` and seal fields live in columns. */
export function bodyOf(record: Record<string, unknown>): Body {
	const {
		id: _id,
		sequence: _sequence,
		recordedAt: _recordedAt,
		recordDigest: _digest,
		chainHash: _chain,
		...body
	} = record;
	return body as Body;
}

/** A stored record as it was digested: the reader view, plus its sequence. */
export function digestedView(record: OrganizationLogRecord) {
	return {
		...readerView({
			...bodyOf(record),
			id: record.id,
			sequence: record.sequence,
			recordedAt: record.recordedAt,
		}),
		sequence: record.sequence,
	};
}

/** The digested view with its seal fields, as an export carries it. */
export function sealedView(record: OrganizationLogRecord) {
	return {
		...digestedView(record),
		recordDigest: record.recordDigest,
		chainHash: record.chainHash,
	};
}
