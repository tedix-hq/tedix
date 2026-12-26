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
	chainHash,
	importSigningKey,
	recordDigest,
	type SigningKey,
} from "@tedix/agent-governance/seal";
import type { OrganizationLogRetentionSummary } from "@tedix/api-contract/schemas/organization-log-retention";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type {
	GatewayChangeRecordCheckpointQuery,
	GatewayChangeRecordCheckpointRow,
	GatewayChangeRecordRangeParams,
	OrganizationAuditEvent,
	OrganizationLogAppendInput,
	OrganizationLogAppendResult,
	OrganizationLogRange,
	OrganizationLogRead,
	OrganizationLogRecord,
	OrganizationLogRetentionQuery,
} from "@tedix/db/queries/durable-sqlite/organization-log-rpc";
import type { WorkspaceEnv } from "./env";
import {
	type BillingReadPosition,
	countBillingReads,
} from "./billing-read-counts";
import { tableNames } from "./organization-store-census";
import {
	archivedManifestKeys,
	closeCheckpoints,
	lastCheckpoint,
	pruneArchived,
	RETENTION_MS,
	readRetention,
	writeMissingBundles,
} from "./organization-log-checkpoints";
import {
	type Body,
	type CheckpointRow,
	readerView,
	type RecordRow,
	toCheckpoint,
	toRecord,
} from "./organization-log-views";

/** A checkpoint closes at this many records, or after `CHECKPOINT_AFTER_MS`. */
export const RECORDS_PER_CHECKPOINT = 500;
export const CHECKPOINT_AFTER_MS = 5 * 60_000;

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

interface LinkedRecord {
	sequence: number;
	id: string;
	recordedAt: string;
	body: Body;
	digest: string;
	link: string;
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

	#signingKey(): Promise<SigningKey | null> {
		const secret = (this.env as { CHANGE_RECORD_SIGNING_KEY?: unknown })
			.CHANGE_RECORD_SIGNING_KEY;
		if (typeof secret !== "string" || !secret.trim())
			return Promise.resolve(null);
		this.#key ??= importSigningKey(secret);
		return this.#key;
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
		const last = lastCheckpoint(this.#sql)?.last_sequence ?? 0;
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
			const key = await this.#signingKey();
			await closeCheckpoints(
				this.#sql,
				this.env,
				organizationId,
				key,
				Number(this.#meta("tail_sequence") ?? 0),
				RECORDS_PER_CHECKPOINT,
			);
			await writeMissingBundles(this.#sql, this.env, organizationId, key);
			await pruneArchived(this.#sql, this.env, organizationId);
		} finally {
			// Idle stores still age; failed archives must not stop retention alarms.
			await this.ctx.storage.setAlarm(Date.now() + CHECKPOINT_AFTER_MS);
		}
	}

	/** Table names only, for the store census. */
	census() {
		return { tables: tableNames(this.#sql) };
	}

	/** Counts only, for the inventory of saved billing answers. */
	billingReadCounts(from?: BillingReadPosition) {
		return countBillingReads(this.ctx.storage, from);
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
		return {
			status: "live",
			value: await readRetention(this.#sql, this.env, organizationId, query),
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
							manifestKeys: archivedManifestKeys(
								this.#sql,
								range.from,
								range.until,
							),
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
