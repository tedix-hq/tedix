/**
 * One organization's log store: its gateway change ledger, chained as each
 * record is appended, checkpointed and signed, with an evidence bundle per
 * checkpoint and a manifest per day in the EU archive.
 *
 * Records keep the gateway ledger's contract byte for byte: the same body
 * JSON, the same digest over the reader view (`GatewayChangeRecordSchema`),
 * the same chain hash and checkpoint statement. Sealed history copied from
 * the main database during the finished move keeps its sequences, digests
 * and chain hashes, and the store's own records continue that chain. A new
 * organization's store starts live: its first append is sequence 1.
 */

import { DurableObject } from "cloudflare:workers";
import {
	DAY_MANIFEST_FORMAT,
	type DayManifest,
	dayManifestKey,
	EVIDENCE_BUNDLE_FORMAT,
	type EvidenceBundle,
	evidenceBundleKey,
} from "@tedix/agent-governance/evidence";
import {
	type CheckpointInput,
	chainHash,
	type DsseEnvelope,
	importSigningKey,
	importVerifyingKey,
	recordDigest,
	type SigningKey,
	sealRun,
	verifyChain,
} from "@tedix/agent-governance/seal";
import {
	type GatewayChangeRecordInput,
	GatewayChangeRecordSchema,
} from "@tedix/api-contract/schemas/audit";
import type { OrganizationLogRetentionSummary } from "@tedix/api-contract/schemas/organization-log-retention";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type {
	GatewayChangeRecordCheckpointQuery,
	GatewayChangeRecordCheckpointRow,
	GatewayChangeRecordRangeParams,
	OrganizationLogAppendInput,
	OrganizationLogAppendResult,
	OrganizationLogRead,
	OrganizationLogRange,
	OrganizationLogRecord,
	OrganizationLogRetentionQuery,
	OrganizationAuditEvent,
} from "@tedix/db/queries/durable-sqlite/organization-log-rpc";
import type { WorkspaceEnv } from "./env";

/** A checkpoint closes at this many records, or after `CHECKPOINT_AFTER_MS`. */
export const RECORDS_PER_CHECKPOINT = 500;
export const CHECKPOINT_AFTER_MS = 5 * 60_000;

const RETENTION_MS = 30 * 24 * 60 * 60_000;
const MANIFEST_KEYS_PER_REPORT = 100;

function utcDayBounds(day: string): [string, string] {
	const start = `${day}T00:00:00.000Z`;
	return [start, new Date(Date.parse(start) + 86_400_000).toISOString()];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS log_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS change_records (
	sequence INTEGER PRIMARY KEY,
	id TEXT NOT NULL UNIQUE,
	recorded_at TEXT NOT NULL,
	resource TEXT NOT NULL,
	actor_id TEXT NOT NULL,
	subject_id TEXT,
	record TEXT NOT NULL,
	record_digest TEXT NOT NULL,
	chain_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS change_records_recorded_at ON change_records(recorded_at, sequence);
CREATE INDEX IF NOT EXISTS change_records_subject ON change_records(subject_id, sequence);
CREATE INDEX IF NOT EXISTS change_records_resource ON change_records(resource, sequence);
CREATE INDEX IF NOT EXISTS change_records_actor ON change_records(actor_id, sequence);
CREATE TABLE IF NOT EXISTS change_record_checkpoints (
	id TEXT PRIMARY KEY,
	first_sequence INTEGER NOT NULL,
	last_sequence INTEGER NOT NULL UNIQUE,
	record_count INTEGER NOT NULL,
	head_chain_hash TEXT NOT NULL,
	previous_checkpoint_digest TEXT,
	previous_chain_hash TEXT,
	checkpoint_digest TEXT NOT NULL,
	sealed_at TEXT NOT NULL,
	envelope TEXT,
	key_id TEXT,
	evidence_bundle_key TEXT
);
CREATE INDEX IF NOT EXISTS change_record_checkpoints_sealed_at ON change_record_checkpoints(sealed_at);
CREATE TABLE IF NOT EXISTS archived_log_ranges (
	checkpoint_id TEXT PRIMARY KEY,
	manifest_key TEXT NOT NULL,
	first_recorded_at TEXT NOT NULL,
	last_recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_events (
	id TEXT PRIMARY KEY,
	event TEXT NOT NULL
);
-- Held appends of the finished cutover from main; emptied when a store went live.
DROP TABLE IF EXISTS pending_change_records;
`;

interface RecordRow {
	sequence: number;
	id: string;
	recorded_at: string;
	record: string;
	record_digest: string;
	chain_hash: string;
	[column: string]: SqlStorageValue;
}

interface CheckpointRow {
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

type Body = Omit<GatewayChangeRecordInput, "id" | "recordedAt">;

interface LinkedRecord {
	sequence: number;
	id: string;
	recordedAt: string;
	body: Body;
	digest: string;
	link: string;
}

/** The record without seal fields, as a reader gets it and as it is digested. */
function readerView(record: Record<string, unknown>) {
	const parsed = GatewayChangeRecordSchema.safeParse(record);
	return parsed.success ? parsed.data : record;
}

function toRecord(row: RecordRow): OrganizationLogRecord {
	return {
		...(JSON.parse(row.record) as Body),
		id: row.id,
		sequence: row.sequence,
		recordedAt: row.recorded_at,
		recordDigest: row.record_digest,
		chainHash: row.chain_hash,
	};
}

function toCheckpoint(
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

function checkpointInput(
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

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return Array.from(new Uint8Array(digest), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
}

/** The record's own fields; `id`, `recordedAt` and seal fields live in columns. */
function bodyOf(record: Record<string, unknown>): Body {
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
function digestedView(record: OrganizationLogRecord) {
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
function sealedView(record: OrganizationLogRecord) {
	return {
		...digestedView(record),
		recordDigest: record.recordDigest,
		chainHash: record.chainHash,
	};
}

export class OrganizationLogStore extends DurableObject<WorkspaceEnv> {
	readonly #sql: SqlStorage;
	#queue: Promise<unknown> = Promise.resolve();
	#key: Promise<SigningKey | null> | undefined;

	constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
		super(ctx, env);
		this.#sql = ctx.storage.sql;
		this.#sql.exec(SCHEMA);
		ctx.blockConcurrencyWhile(async () => {
			// Stores created before retention may have no alarm left after sealing.
			if (
				this.#meta("organization_id") &&
				(await ctx.storage.getAlarm()) === null
			)
				await ctx.storage.setAlarm(Date.now() + CHECKPOINT_AFTER_MS);
		});
	}

	/**
	 * Serialize appends so Web Crypto can yield between reading and advancing
	 * the tail without two writes using the same sequence.
	 */
	#serial<T>(step: () => Promise<T>): Promise<T> {
		const next = this.#queue.then(step);
		this.#queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	#meta(key: string): string | null {
		const [row] = this.#sql
			.exec<{ value: string }>("SELECT value FROM log_meta WHERE key = ?", key)
			.toArray();
		return row?.value ?? null;
	}

	#setMeta(key: string, value: string | null) {
		if (value === null)
			this.#sql.exec("DELETE FROM log_meta WHERE key = ?", key);
		else
			this.#sql.exec(
				"INSERT INTO log_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
				key,
				value,
			);
	}

	/** The object is named after one organization; refuse any other. */
	#bind(organizationId: string) {
		const bound = this.#meta("organization_id");
		if (bound === null) this.#setMeta("organization_id", organizationId);
		else if (bound !== organizationId)
			throw new Error(
				"Organization log store scope does not match this object",
			);
	}

	#tail(): { sequence: number; chainHash: string | null } | null {
		const sequence = this.#meta("tail_sequence");
		if (sequence === null) return null;
		return {
			sequence: Number(sequence),
			chainHash: this.#meta("tail_chain_hash"),
		};
	}

	#lastCheckpoint(): CheckpointRow | null {
		const [row] = this.#sql
			.exec<CheckpointRow>(
				"SELECT * FROM change_record_checkpoints ORDER BY last_sequence DESC LIMIT 1",
			)
			.toArray();
		return row ?? null;
	}

	#signingKey(): Promise<SigningKey | null> {
		const secret = (this.env as { CHANGE_RECORD_SIGNING_KEY?: unknown })
			.CHANGE_RECORD_SIGNING_KEY;
		if (typeof secret !== "string" || !secret.trim())
			return Promise.resolve(null);
		this.#key ??= importSigningKey(secret);
		return this.#key;
	}

	#keyId(key: SigningKey): string {
		const id = (this.env as { CHANGE_RECORD_SIGNING_KEY_ID?: unknown })
			.CHANGE_RECORD_SIGNING_KEY_ID;
		return typeof id === "string" && id.trim() ? id.trim() : key.fingerprint;
	}

	#recordById(id: string): OrganizationLogRecord | null {
		const [row] = this.#sql
			.exec<RecordRow>("SELECT * FROM change_records WHERE id = ?", id)
			.toArray();
		return row ? toRecord(row) : null;
	}

	/** Digest and link records after `after`, in order; writes nothing. */
	async #link(
		after: { sequence: number; chainHash: string | null } | null,
		records: Array<{ id: string; recordedAt: string; body: Body }>,
	): Promise<LinkedRecord[]> {
		const linked: LinkedRecord[] = [];
		let sequence = after?.sequence ?? 0;
		let previous = after?.chainHash ?? null;
		for (const { id, recordedAt, body } of records) {
			sequence += 1;
			const digest = await recordDigest(
				readerView({ ...body, id, sequence, recordedAt }),
			);
			const link = await chainHash(previous, sequence, digest);
			linked.push({ sequence, id, recordedAt, body, digest, link });
			previous = link;
		}
		return linked;
	}

	/** Insert linked records and move the tail. Synchronous: no await inside. */
	#insertLinked(linked: LinkedRecord[]) {
		for (const r of linked)
			this.#sql.exec(
				"INSERT INTO change_records (sequence, id, recorded_at, resource, actor_id, subject_id, record, record_digest, chain_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				r.sequence,
				r.id,
				r.recordedAt,
				r.body.resource,
				r.body.actor.id,
				r.body.subject?.id ?? null,
				JSON.stringify(r.body),
				r.digest,
				r.link,
			);
		const last = linked.at(-1);
		if (!last) return;
		this.#setMeta("tail_sequence", String(last.sequence));
		this.#setMeta("tail_chain_hash", last.link);
	}

	async organizationAuditAppend(
		organizationId: string,
		events: OrganizationAuditEvent[],
		ignoreDuplicateIds: string[] = [],
	): Promise<OrganizationLogRead<OrganizationAuditEvent[]>> {
		this.#bind(organizationId);
		if (events.length > 500)
			throw new Error("Audit delivery page is too large");
		const stored = this.ctx.storage.transactionSync(() =>
			events.map((event) => {
				if (event.organizationId !== organizationId)
					throw new Error("Audit organization mismatch");
				const encoded = JSON.stringify(event);
				const [prior] = this.#sql
					.exec<{ event: string }>(
						"SELECT event FROM audit_events WHERE id = ?",
						event.id,
					)
					.toArray();
				if (
					prior &&
					stableStringify(JSON.parse(prior.event)) !== stableStringify(event) &&
					!ignoreDuplicateIds.includes(event.id)
				)
					throw new Error(`Audit event collision: ${event.id}`);
				if (!prior)
					this.#sql.exec(
						"INSERT INTO audit_events (id, event) VALUES (?, ?)",
						event.id,
						encoded,
					);
				return JSON.parse(prior?.event ?? encoded) as OrganizationAuditEvent;
			}),
		);
		return { status: "live", value: stored };
	}

	async organizationAuditGet(
		organizationId: string,
		id: string,
	): Promise<OrganizationLogRead<OrganizationAuditEvent | null>> {
		this.#bind(organizationId);
		const [row] = this.#sql
			.exec<{ event: string }>(
				"SELECT event FROM audit_events WHERE id = ?",
				id,
			)
			.toArray();
		return {
			status: "live",
			value: row ? (JSON.parse(row.event) as OrganizationAuditEvent) : null,
		};
	}

	async organizationLogAppend(
		organizationId: string,
		input: OrganizationLogAppendInput,
	): Promise<OrganizationLogAppendResult> {
		this.#bind(organizationId);
		const { id, recordedAt, ...body } = input;
		const record = await this.#serial(async () => {
			const stored = this.#recordById(id);
			if (stored) return stored;
			const linked = await this.#link(this.#tail(), [{ id, recordedAt, body }]);
			this.#insertLinked(linked);
			return this.#recordById(id) as OrganizationLogRecord;
		});
		await this.#scheduleCheckpoint();
		return { status: "stored", record };
	}

	#uncheckpointed(): number {
		const last = this.#lastCheckpoint()?.last_sequence ?? 0;
		return Number(this.#meta("tail_sequence") ?? 0) - last;
	}

	async #scheduleCheckpoint() {
		const alarm = await this.ctx.storage.getAlarm();
		const now = Date.now();
		// Wake the alarm early at the size threshold. Sealing and archive I/O
		// stay off the append path even when many writers hit the same store.
		if (this.#uncheckpointed() >= RECORDS_PER_CHECKPOINT) {
			if (alarm === null || alarm > now) await this.ctx.storage.setAlarm(now);
		} else if (alarm === null) {
			await this.ctx.storage.setAlarm(now + CHECKPOINT_AFTER_MS);
		}
	}

	override async alarm() {
		const organizationId = this.#meta("organization_id");
		if (!organizationId) return;
		try {
			await this.#closeCheckpoints(organizationId);
			await this.#writeMissingBundles(organizationId);
			await this.#pruneArchived(organizationId);
		} finally {
			// Idle stores still age; failed archives must not stop retention alarms.
			await this.ctx.storage.setAlarm(Date.now() + CHECKPOINT_AFTER_MS);
		}
	}

	/** Seal the appended prefix captured by this alarm in runs of at most 500. */
	async #closeCheckpoints(organizationId: string): Promise<void> {
		const key = await this.#signingKey();
		if (!key) {
			// An unsigned checkpoint would be a permanent unsigned link in the
			// chain. Records stay chained but unsealed until the key is set.
			console.error(
				JSON.stringify({
					event: "organization_log.signing_key_missing",
					organizationId,
					uncheckpointedRecords: this.#uncheckpointed(),
				}),
			);
			return;
		}
		const throughSequence = Number(this.#meta("tail_sequence") ?? 0);
		for (;;) {
			const last = this.#lastCheckpoint();
			const rows = this.#sql
				.exec<RecordRow>(
					"SELECT * FROM change_records WHERE sequence > ? AND sequence <= ? ORDER BY sequence LIMIT ?",
					last?.last_sequence ?? 0,
					throughSequence,
					RECORDS_PER_CHECKPOINT,
				)
				.toArray();
			if (rows.length === 0) return;
			const records = rows.map(toRecord);
			const sealedAt = new Date().toISOString();
			const { seals, checkpoint } = await sealRun({
				organizationId,
				records: records.map(digestedView),
				previousChainHash: last?.head_chain_hash ?? null,
				previousCheckpointDigest: last?.checkpoint_digest ?? null,
				sealedAt,
				signer: key
					? { privateKey: key.privateKey, keyId: this.#keyId(key) }
					: undefined,
			});
			seals.forEach((seal, i) => {
				if (seal.chainHash !== records[i]?.chainHash)
					throw new Error(
						`Record ${seal.sequence} does not match its stored chain hash`,
					);
			});
			this.#sql.exec(
				"INSERT INTO change_record_checkpoints (id, first_sequence, last_sequence, record_count, head_chain_hash, previous_checkpoint_digest, previous_chain_hash, checkpoint_digest, sealed_at, envelope, key_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				crypto.randomUUID(),
				checkpoint.firstSequence,
				checkpoint.lastSequence,
				checkpoint.recordCount,
				checkpoint.headChainHash,
				checkpoint.previousCheckpointDigest,
				checkpoint.previousChainHash,
				checkpoint.digest,
				sealedAt,
				checkpoint.envelope ? JSON.stringify(checkpoint.envelope) : null,
				checkpoint.envelope && key ? this.#keyId(key) : null,
			);
		}
	}

	/** Write the bundle and manifest entry of every checkpoint that has none. */
	async #writeMissingBundles(organizationId: string) {
		const bucket = (this.env as { R2_BUCKET?: R2Bucket }).R2_BUCKET;
		if (!bucket) return;
		const key = await this.#signingKey();
		const rows = this.#sql
			.exec<CheckpointRow>(
				"SELECT * FROM change_record_checkpoints WHERE evidence_bundle_key IS NULL ORDER BY last_sequence LIMIT 50",
			)
			.toArray();
		for (const row of rows) {
			const checkpoint = toCheckpoint(row, organizationId);
			const records = this.#sql
				.exec<RecordRow>(
					"SELECT * FROM change_records WHERE sequence BETWEEN ? AND ? ORDER BY sequence",
					row.first_sequence,
					row.last_sequence,
				)
				.toArray()
				.map((r) => sealedView(toRecord(r)));
			const signed = row.envelope !== null && key !== null;
			const verified = await verifyChain({
				records: records as never,
				checkpoints: [checkpointInput(checkpoint, signed)],
				publicKey: signed ? key.publicKey : null,
				allowUnsigned: true,
			});
			if (!verified.ok)
				throw new Error(
					`Checkpoint ending at ${row.last_sequence} does not verify: ${verified.message}`,
				);
			const bundle: EvidenceBundle = {
				format: EVIDENCE_BUNDLE_FORMAT,
				checkpointId: row.id,
				writtenAt: new Date().toISOString(),
				checkpoint: checkpointInput(checkpoint, true),
				records,
				publicKey: signed
					? {
							keyId: this.#keyId(key),
							algorithm: "Ed25519",
							spki: key.publicKeySpki,
						}
					: null,
				verification: {
					recordsVerified: verified.recordsVerified,
					signature: signed
						? "verified"
						: row.envelope
							? "not_checked"
							: "unsigned",
				},
			};
			const objectKey = evidenceBundleKey(checkpoint);
			const body = JSON.stringify(bundle);
			await bucket.put(objectKey, body, {
				httpMetadata: { contentType: "application/json" },
				customMetadata: {
					checkpointDigest: row.checkpoint_digest,
					recordCount: String(row.record_count),
				},
			});
			const stored = await bucket.head(objectKey);
			if (stored?.customMetadata?.checkpointDigest !== row.checkpoint_digest)
				throw new Error("The stored bundle could not be confirmed");
			await this.#addToManifest(
				bucket,
				checkpoint,
				objectKey,
				await sha256Hex(body),
			);
			this.#sql.exec(
				"UPDATE change_record_checkpoints SET evidence_bundle_key = ? WHERE id = ?",
				objectKey,
				row.id,
			);
		}
	}

	/** Add one checkpoint to its day's manifest. The store is its only writer. */
	async #addToManifest(
		bucket: R2Bucket,
		checkpoint: GatewayChangeRecordCheckpointRow,
		bundleKey: string,
		bundleSha256: string,
	) {
		const day = checkpoint.sealedAt.slice(0, 10);
		const key = dayManifestKey(checkpoint.organizationId, day);
		const existing = await bucket.get(key);
		const manifest: DayManifest = existing
			? ((await existing.json()) as DayManifest)
			: {
					format: DAY_MANIFEST_FORMAT,
					organizationId: checkpoint.organizationId,
					day,
					updatedAt: "",
					checkpoints: [],
				};
		if (!manifest.checkpoints.some((c) => c.checkpointId === checkpoint.id))
			manifest.checkpoints.push({
				checkpointId: checkpoint.id,
				firstSequence: checkpoint.firstSequence,
				lastSequence: checkpoint.lastSequence,
				recordCount: checkpoint.recordCount,
				checkpointDigest: checkpoint.checkpointDigest,
				bundleKey,
				bundleSha256,
			});
		manifest.checkpoints.sort((a, b) => a.lastSequence - b.lastSequence);
		manifest.updatedAt = new Date().toISOString();
		await bucket.put(key, JSON.stringify(manifest), {
			httpMetadata: { contentType: "application/json" },
		});
	}

	/** Verify a complete sealing day using only its downloaded archive objects. */
	async #verifyArchivedDay(
		bucket: R2Bucket,
		organizationId: string,
		day: string,
		cutoff: string,
	) {
		const object = await bucket.get(dayManifestKey(organizationId, day));
		if (!object) throw new Error("Archive day manifest is missing");
		const manifest = await object.json<DayManifest>();
		const checkpoints = this.#sql
			.exec<CheckpointRow>(
				"SELECT * FROM change_record_checkpoints WHERE sealed_at >= ? AND sealed_at < ? ORDER BY last_sequence",
				...utcDayBounds(day),
			)
			.toArray();
		if (
			manifest.format !== DAY_MANIFEST_FORMAT ||
			manifest.organizationId !== organizationId ||
			manifest.day !== day ||
			manifest.checkpoints.length !== checkpoints.length
		)
			throw new Error("Archive day manifest does not match its checkpoints");
		const eligible: Array<{
			checkpointId: string;
			firstSequence: number;
			lastSequence: number;
			firstRecordedAt: string;
			lastRecordedAt: string;
			recordCount: number;
		}> = [];
		let records = 0;
		let previous: CheckpointInput | undefined;
		for (const [i, row] of checkpoints.entries()) {
			const entry = manifest.checkpoints[i];
			if (
				!entry ||
				entry.checkpointId !== row.id ||
				entry.checkpointDigest !== row.checkpoint_digest ||
				entry.firstSequence !== row.first_sequence ||
				entry.lastSequence !== row.last_sequence ||
				entry.recordCount !== row.record_count ||
				entry.bundleKey !== row.evidence_bundle_key
			)
				throw new Error("Archive manifest checkpoint does not match");
			const stored = await bucket.get(entry.bundleKey);
			if (!stored) throw new Error("Archive checkpoint bundle is missing");
			const body = await stored.text();
			if ((await sha256Hex(body)) !== entry.bundleSha256)
				throw new Error("Archive checkpoint bundle digest does not match");
			const bundle = JSON.parse(body) as EvidenceBundle;
			if (
				bundle.format !== EVIDENCE_BUNDLE_FORMAT ||
				bundle.checkpointId !== row.id ||
				JSON.stringify(bundle.checkpoint) !==
					JSON.stringify(
						checkpointInput(toCheckpoint(row, organizationId), true),
					)
			)
				throw new Error("Archive checkpoint statement does not match");
			const verified = await verifyChain({
				records: bundle.records as never,
				checkpoints: [bundle.checkpoint],
				publicKey: bundle.publicKey
					? await importVerifyingKey(bundle.publicKey.spki)
					: null,
			});
			if (!verified.ok || verified.recordsVerified !== row.record_count)
				throw new Error("Archive checkpoint does not verify");
			records += verified.recordsVerified;
			if (
				previous &&
				(bundle.checkpoint.firstSequence !== previous.lastSequence + 1 ||
					bundle.checkpoint.previousChainHash !== previous.headChainHash ||
					bundle.checkpoint.previousCheckpointDigest !==
						manifest.checkpoints[i - 1]!.checkpointDigest)
			)
				throw new Error("Archive day checkpoint chain does not link");
			previous = bundle.checkpoint;
			const times = bundle.records
				.map((r) => String(r.recordedAt))
				.filter((t) => t < cutoff)
				.sort();
			if (times.length)
				eligible.push({
					checkpointId: bundle.checkpointId,
					firstSequence: bundle.checkpoint.firstSequence,
					lastSequence: bundle.checkpoint.lastSequence,
					firstRecordedAt: times[0]!,
					lastRecordedAt: times.at(-1)!,
					recordCount: times.length,
				});
		}
		return { eligible, checkpoints: checkpoints.length, records };
	}

	/** No deletion until the entire sealing day has verified from R2 alone. */
	async #pruneArchived(organizationId: string) {
		const bucket = (this.env as { R2_BUCKET?: R2Bucket }).R2_BUCKET;
		if (!bucket) return;
		const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
		const days = this.#sql
			.exec<{ day: string }>(
				"SELECT DISTINCT substr(c.sealed_at, 1, 10) AS day FROM change_record_checkpoints c WHERE EXISTS (SELECT 1 FROM change_records r WHERE r.sequence BETWEEN c.first_sequence AND c.last_sequence AND r.recorded_at < ?) ORDER BY day LIMIT 1",
				cutoff,
			)
			.toArray();
		for (const { day } of days) {
			const { eligible } = await this.#verifyArchivedDay(
				bucket,
				organizationId,
				day,
				cutoff,
			);
			// No awaits between the archive index and deletion: the same storage
			// turn commits both, and appends cannot change the sealed sequences.
			for (const checkpoint of eligible) {
				this.#sql.exec(
					"INSERT INTO archived_log_ranges (checkpoint_id, manifest_key, first_recorded_at, last_recorded_at) VALUES (?, ?, ?, ?) ON CONFLICT(checkpoint_id) DO UPDATE SET last_recorded_at = MAX(last_recorded_at, excluded.last_recorded_at)",
					checkpoint.checkpointId,
					dayManifestKey(organizationId, day),
					checkpoint.firstRecordedAt,
					checkpoint.lastRecordedAt,
				);
				this.#sql.exec(
					"DELETE FROM change_records WHERE sequence BETWEEN ? AND ? AND recorded_at < ?",
					checkpoint.firstSequence,
					checkpoint.lastSequence,
					cutoff,
				);
			}
		}
	}

	#live<T>(organizationId: string, read: () => T): OrganizationLogRead<T> {
		this.#bind(organizationId);
		return { status: "live", value: read() };
	}

	async organizationLogList(
		organizationId: string,
		query: {
			resource?: string;
			actorId?: string;
			afterSequence?: number;
			limit: number;
		},
	): Promise<OrganizationLogRead<OrganizationLogRecord[]>> {
		return this.#live(organizationId, () => {
			const where = ["sequence > ?"];
			const params: SqlStorageValue[] = [query.afterSequence ?? 0];
			if (query.resource !== undefined) {
				where.push("resource = ?");
				params.push(query.resource);
			}
			if (query.actorId !== undefined) {
				where.push("actor_id = ?");
				params.push(query.actorId);
			}
			return this.#sql
				.exec<RecordRow>(
					`SELECT * FROM change_records WHERE ${where.join(" AND ")} ORDER BY sequence LIMIT ?`,
					...params,
					query.limit,
				)
				.toArray()
				.map(toRecord);
		});
	}

	async organizationLogGet(
		organizationId: string,
		id: string,
	): Promise<OrganizationLogRead<OrganizationLogRecord | null>> {
		return this.#live(organizationId, () => this.#recordById(id));
	}

	#archivedManifestKeys(from: string, until: string, limit = -1) {
		return this.#sql
			.exec<{ manifest_key: string }>(
				"SELECT DISTINCT manifest_key FROM archived_log_ranges WHERE first_recorded_at < ? AND last_recorded_at >= ? ORDER BY manifest_key LIMIT ?",
				until,
				from,
				limit,
			)
			.toArray()
			.map((row) => row.manifest_key);
	}

	async organizationLogRetention(
		organizationId: string,
		query: OrganizationLogRetentionQuery,
	): Promise<
		OrganizationLogRead<
			OrganizationLogRetentionSummary & { workspaceBuild: string }
		>
	> {
		const bound = this.#meta("organization_id");
		if (bound !== null && bound !== organizationId)
			throw new Error(
				"Organization log store scope does not match this object",
			);
		const now = Date.now();
		const observedAt = new Date(now).toISOString();
		const cutoff = new Date(now - RETENTION_MS).toISOString();
		const archive = query.archiveDay
			? await this.#readRetentionArchive(
					organizationId,
					query.archiveDay,
					cutoff,
				)
			: null;
		const [from, until] = utcDayBounds(query.recordDay);
		const live = this.#sql
			.exec<{ total: number; expired: number }>(
				"SELECT COUNT(*) AS total, COUNT(CASE WHEN recorded_at < ? THEN 1 END) AS expired FROM change_records WHERE recorded_at >= ? AND recorded_at < ?",
				cutoff,
				from,
				until,
			)
			.one();
		const keys = this.#archivedManifestKeys(
			from,
			until,
			MANIFEST_KEYS_PER_REPORT + 1,
		);
		return {
			status: "live",
			value: {
				store: "organization-log",
				workspaceBuild: this.env.GIT_SHA ?? "unknown",
				observedAt,
				cutoff,
				range: {
					recordDay: query.recordDay,
					liveBeforeCutoff: live.expired,
					liveAtOrAfterCutoff: live.total - live.expired,
					manifestKeys: keys.slice(0, MANIFEST_KEYS_PER_REPORT),
					hasMoreManifestKeys: keys.length > MANIFEST_KEYS_PER_REPORT,
				},
				archive,
			},
		};
	}

	async #readRetentionArchive(
		organizationId: string,
		day: string,
		cutoff: string,
	): Promise<NonNullable<OrganizationLogRetentionSummary["archive"]>> {
		const manifestKey = dayManifestKey(organizationId, day);
		const [from, until] = utcDayBounds(day);
		const bucket = (this.env as { R2_BUCKET?: R2Bucket }).R2_BUCKET;
		const verified = bucket
			? await this.#verifyArchivedDay(
					bucket,
					organizationId,
					day,
					cutoff,
				).catch(() => null)
			: null;
		const retained = this.#sql
			.exec<{ checkpoints: number; records: number }>(
				"SELECT COUNT(*) AS checkpoints, COALESCE(SUM(record_count), 0) AS records FROM change_record_checkpoints WHERE sealed_at >= ? AND sealed_at < ?",
				from,
				until,
			)
			.one();
		const live = this.#sql
			.exec<{ total: number; expired: number }>(
				"SELECT COUNT(*) AS total, COUNT(CASE WHEN r.recorded_at < ? THEN 1 END) AS expired FROM change_record_checkpoints c JOIN change_records r ON r.sequence BETWEEN c.first_sequence AND c.last_sequence WHERE c.sealed_at >= ? AND c.sealed_at < ?",
				cutoff,
				from,
				until,
			)
			.one();
		const indexed = new Map(
			this.#sql
				.exec<{ checkpoint_id: string; first: string; last: string }>(
					"SELECT checkpoint_id, first_recorded_at AS first, last_recorded_at AS last FROM archived_log_ranges WHERE manifest_key = ?",
					manifestKey,
				)
				.toArray()
				.map((row) => [row.checkpoint_id, row]),
		);
		const complete =
			verified?.checkpoints === retained.checkpoints &&
			verified.records === retained.records
				? verified
				: null;
		const eligible = complete?.eligible ?? [];
		const covered = eligible.filter(
			({ checkpointId, firstRecordedAt, lastRecordedAt }) => {
				const range = indexed.get(checkpointId);
				return (
					range &&
					range.first === firstRecordedAt &&
					range.last >= lastRecordedAt
				);
			},
		).length;
		let status: NonNullable<
			OrganizationLogRetentionSummary["archive"]
		>["status"] = "unverified";
		if (!bucket) status = "unavailable";
		else if (retained.checkpoints === 0 && indexed.size === 0) status = "empty";
		else if (complete && complete.checkpoints > 0) status = "verified";
		return {
			day,
			manifestKey,
			status,
			retainedCheckpoints: retained.checkpoints,
			indexedCheckpoints: indexed.size,
			liveBeforeCutoff: live.expired,
			liveAtOrAfterCutoff: live.total - live.expired,
			verifiedBundles: complete?.checkpoints ?? 0,
			verifiedRecords: complete?.records ?? 0,
			verifiedRecordsBeforeCutoff: eligible.reduce(
				(total, row) => total + row.recordCount,
				0,
			),
			coveredCheckpointsBeforeCutoff: covered,
			indexCoversVerifiedPrunedRecords:
				eligible.length > 0 &&
				covered === eligible.length &&
				live.expired === 0,
		};
	}

	async organizationLogRange(
		organizationId: string,
		range: GatewayChangeRecordRangeParams,
		page: { afterSequence?: number; limit: number },
	): Promise<OrganizationLogRead<OrganizationLogRange>> {
		return this.#live(organizationId, () => {
			const where = ["recorded_at >= ?", "recorded_at < ?"];
			const params: SqlStorageValue[] = [range.from, range.until];
			if (range.resource !== undefined) {
				where.push("resource = ?");
				params.push(range.resource);
			}
			if (range.actorId !== undefined) {
				where.push("actor_id = ?");
				params.push(range.actorId);
			}
			if (range.subjectId !== undefined) {
				where.push("subject_id = ?");
				params.push(range.subjectId);
			}
			const filter = where.join(" AND ");
			const [counted] = this.#sql
				.exec<{ n: number }>(
					`SELECT COUNT(*) AS n FROM change_records WHERE ${filter}`,
					...params,
				)
				.toArray();
			const records = this.#sql
				.exec<RecordRow>(
					`SELECT * FROM change_records WHERE ${filter} AND sequence > ? ORDER BY sequence LIMIT ?`,
					...params,
					page.afterSequence ?? 0,
					page.limit,
				)
				.toArray()
				.map(toRecord);
			const archivedBefore = new Date(Date.now() - RETENTION_MS).toISOString();
			const archive =
				range.from < archivedBefore
					? {
							archivedBefore,
							manifestKeys: this.#archivedManifestKeys(range.from, range.until),
						}
					: {};
			return { records, count: counted?.n ?? 0, ...archive };
		});
	}

	async organizationLogCheckpoints(
		organizationId: string,
		query: GatewayChangeRecordCheckpointQuery,
	): Promise<OrganizationLogRead<GatewayChangeRecordCheckpointRow[]>> {
		return this.#live(organizationId, () => {
			const where: string[] = ["1 = 1"];
			const params: SqlStorageValue[] = [];
			if (query.fromSequence !== undefined) {
				where.push("last_sequence >= ?");
				params.push(query.fromSequence);
			}
			if (query.untilSequence !== undefined) {
				where.push("first_sequence <= ?");
				params.push(query.untilSequence);
			}
			if (query.sealedFrom !== undefined) {
				where.push("sealed_at >= ?");
				params.push(query.sealedFrom);
			}
			if (query.sealedUntil !== undefined) {
				where.push("sealed_at < ?");
				params.push(query.sealedUntil);
			}
			if (query.afterLastSequence !== undefined) {
				where.push("last_sequence > ?");
				params.push(query.afterLastSequence);
			}
			return this.#sql
				.exec<CheckpointRow>(
					`SELECT * FROM change_record_checkpoints WHERE ${where.join(" AND ")} ORDER BY last_sequence LIMIT ?`,
					...params,
					query.limit,
				)
				.toArray()
				.map((row) => toCheckpoint(row, organizationId));
		});
	}
}
