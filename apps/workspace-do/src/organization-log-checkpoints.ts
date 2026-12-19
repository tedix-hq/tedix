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
	importVerifyingKey,
	type SigningKey,
	sealRun,
	verifyChain,
} from "@tedix/agent-governance/seal";
import type { OrganizationLogRetentionSummary } from "@tedix/api-contract/schemas/organization-log-retention";
import type {
	GatewayChangeRecordCheckpointRow,
	OrganizationLogRetentionQuery,
} from "@tedix/db/queries/durable-sqlite/organization-log-rpc";
import type { WorkspaceEnv } from "./env";
import {
	type CheckpointRow,
	checkpointInput,
	digestedView,
	type RecordRow,
	sealedView,
	sha256Hex,
	toCheckpoint,
	toRecord,
	utcDayBounds,
} from "./organization-log-views";

export const RETENTION_MS = 30 * 24 * 60 * 60_000;
const MANIFEST_KEYS_PER_REPORT = 100;

export function lastCheckpoint(sql: SqlStorage): CheckpointRow | null {
	const [row] = sql
		.exec<CheckpointRow>(
			"SELECT * FROM change_record_checkpoints ORDER BY last_sequence DESC LIMIT 1",
		)
		.toArray();
	return row ?? null;
}

export function keyId(env: WorkspaceEnv, key: SigningKey): string {
	const id = (env as { CHANGE_RECORD_SIGNING_KEY_ID?: unknown })
		.CHANGE_RECORD_SIGNING_KEY_ID;
	return typeof id === "string" && id.trim() ? id.trim() : key.fingerprint;
}

/** Seal the appended prefix captured by this alarm in runs of at most 500. */
export async function closeCheckpoints(
	sql: SqlStorage,
	env: WorkspaceEnv,
	organizationId: string,
	key: SigningKey | null,
	throughSequence: number,
	recordsPerCheckpoint: number,
): Promise<void> {
	if (!key) {
		// An unsigned checkpoint would be a permanent unsigned link in the
		// chain. Records stay chained but unsealed until the key is set.
		console.error(
			JSON.stringify({
				event: "organization_log.signing_key_missing",
				organizationId,
				uncheckpointedRecords:
					throughSequence - (lastCheckpoint(sql)?.last_sequence ?? 0),
			}),
		);
		return;
	}
	for (;;) {
		const last = lastCheckpoint(sql);
		const rows = sql
			.exec<RecordRow>(
				"SELECT * FROM change_records WHERE sequence > ? AND sequence <= ? ORDER BY sequence LIMIT ?",
				last?.last_sequence ?? 0,
				throughSequence,
				recordsPerCheckpoint,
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
				? { privateKey: key.privateKey, keyId: keyId(env, key) }
				: undefined,
		});
		seals.forEach((seal, i) => {
			if (seal.chainHash !== records[i]?.chainHash)
				throw new Error(
					`Record ${seal.sequence} does not match its stored chain hash`,
				);
		});
		sql.exec(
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
			checkpoint.envelope && key ? keyId(env, key) : null,
		);
	}
}

/** Write the bundle and manifest entry of every checkpoint that has none. */
export async function writeMissingBundles(
	sql: SqlStorage,
	env: WorkspaceEnv,
	organizationId: string,
	key: SigningKey | null,
) {
	const bucket = (env as { R2_BUCKET?: R2Bucket }).R2_BUCKET;
	if (!bucket) return;
	const rows = sql
		.exec<CheckpointRow>(
			"SELECT * FROM change_record_checkpoints WHERE evidence_bundle_key IS NULL ORDER BY last_sequence LIMIT 50",
		)
		.toArray();
	for (const row of rows) {
		const checkpoint = toCheckpoint(row, organizationId);
		const records = sql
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
						keyId: keyId(env, key),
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
		await addToManifest(bucket, checkpoint, objectKey, await sha256Hex(body));
		sql.exec(
			"UPDATE change_record_checkpoints SET evidence_bundle_key = ? WHERE id = ?",
			objectKey,
			row.id,
		);
	}
}

/** Add one checkpoint to its day's manifest. The store is its only writer. */
async function addToManifest(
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
async function verifyArchivedDay(
	sql: SqlStorage,
	bucket: R2Bucket,
	organizationId: string,
	day: string,
	cutoff: string,
) {
	const object = await bucket.get(dayManifestKey(organizationId, day));
	if (!object) throw new Error("Archive day manifest is missing");
	const manifest = await object.json<DayManifest>();
	const checkpoints = sql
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
				JSON.stringify(checkpointInput(toCheckpoint(row, organizationId), true))
		)
			throw new Error("Archive checkpoint statement does not match");
		// Bundles copied from the main database carry no key when the checkpoint
		// was unsigned or signed with an earlier key. The statement above already
		// matches this store's own row, so their records are checked against its
		// head chain hash alone.
		const verified = await verifyChain({
			records: bundle.records as never,
			checkpoints: [
				bundle.publicKey
					? bundle.checkpoint
					: { ...bundle.checkpoint, envelope: null },
			],
			publicKey: bundle.publicKey
				? await importVerifyingKey(bundle.publicKey.spki)
				: null,
			allowUnsigned: !bundle.publicKey,
		});
		if (!verified.ok || verified.recordsVerified !== row.record_count) {
			console.error(
				JSON.stringify({
					event: "organization_log.archive_checkpoint_unverified",
					organizationId,
					day,
					checkpointId: row.id,
					firstSequence: row.first_sequence,
					lastSequence: row.last_sequence,
					recordCount: row.record_count,
					bundleRecords: bundle.records.length,
					recordsVerified: verified.ok ? verified.recordsVerified : null,
					reason: verified.ok ? "count" : verified.reason,
					sequence: verified.ok ? null : verified.sequence,
					message: verified.ok ? null : verified.message,
					signed: row.envelope !== null,
					keyId: row.key_id,
					publicKey: bundle.publicKey?.keyId ?? null,
					signature: bundle.verification?.signature ?? null,
				}),
			);
			throw new Error(
				`Archive checkpoint does not verify: ${row.id} ending at ${row.last_sequence}`,
			);
		}
		records += verified.recordsVerified;
		if (previous) {
			// Checkpoints copied from the main database keep main's sequences,
			// which were shared by every organization, so one organization's
			// checkpoints can skip sequences. The chain hash and checkpoint
			// digest links still prove that no record of this organization is
			// missing in between, as verifyChain accepts.
			const previousDigest = manifest.checkpoints[i - 1]!.checkpointDigest;
			const mismatches = [
				bundle.checkpoint.firstSequence <= previous.lastSequence &&
					"firstSequence",
				bundle.checkpoint.previousChainHash !== previous.headChainHash &&
					"previousChainHash",
				bundle.checkpoint.previousCheckpointDigest !== previousDigest &&
					"previousCheckpointDigest",
			].filter(Boolean);
			if (mismatches.length) {
				console.error(
					JSON.stringify({
						event: "organization_log.archive_checkpoint_chain_unlinked",
						organizationId,
						day,
						checkpointId: row.id,
						previousCheckpointId: manifest.checkpoints[i - 1]!.checkpointId,
						mismatches,
						firstSequence: bundle.checkpoint.firstSequence,
						minimumFirstSequence: previous.lastSequence + 1,
						previousChainHash: bundle.checkpoint.previousChainHash,
						expectedPreviousChainHash: previous.headChainHash,
						previousCheckpointDigest:
							bundle.checkpoint.previousCheckpointDigest,
						expectedPreviousCheckpointDigest: previousDigest,
						signed: row.envelope !== null,
						keyId: row.key_id,
					}),
				);
				throw new Error(
					`Archive day checkpoint chain does not link: ${row.id} ending at ${row.last_sequence}`,
				);
			}
		}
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
export async function pruneArchived(
	sql: SqlStorage,
	env: WorkspaceEnv,
	organizationId: string,
) {
	const bucket = (env as { R2_BUCKET?: R2Bucket }).R2_BUCKET;
	if (!bucket) return;
	const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
	const days = sql
		.exec<{ day: string }>(
			"SELECT DISTINCT substr(c.sealed_at, 1, 10) AS day FROM change_record_checkpoints c WHERE EXISTS (SELECT 1 FROM change_records r WHERE r.sequence BETWEEN c.first_sequence AND c.last_sequence AND r.recorded_at < ?) ORDER BY day LIMIT 1",
			cutoff,
		)
		.toArray();
	for (const { day } of days) {
		const { eligible } = await verifyArchivedDay(
			sql,
			bucket,
			organizationId,
			day,
			cutoff,
		);
		// No awaits between the archive index and deletion: the same storage
		// turn commits both, and appends cannot change the sealed sequences.
		for (const checkpoint of eligible) {
			sql.exec(
				"INSERT INTO archived_log_ranges (checkpoint_id, manifest_key, first_recorded_at, last_recorded_at) VALUES (?, ?, ?, ?) ON CONFLICT(checkpoint_id) DO UPDATE SET last_recorded_at = MAX(last_recorded_at, excluded.last_recorded_at)",
				checkpoint.checkpointId,
				dayManifestKey(organizationId, day),
				checkpoint.firstRecordedAt,
				checkpoint.lastRecordedAt,
			);
			sql.exec(
				"DELETE FROM change_records WHERE sequence BETWEEN ? AND ? AND recorded_at < ?",
				checkpoint.firstSequence,
				checkpoint.lastSequence,
				cutoff,
			);
		}
	}
}
export function archivedManifestKeys(
	sql: SqlStorage,
	from: string,
	until: string,
	limit = -1,
) {
	return sql
		.exec<{ manifest_key: string }>(
			"SELECT DISTINCT manifest_key FROM archived_log_ranges WHERE first_recorded_at < ? AND last_recorded_at >= ? ORDER BY manifest_key LIMIT ?",
			until,
			from,
			limit,
		)
		.toArray()
		.map((row) => row.manifest_key);
}
export async function readRetentionArchive(
	sql: SqlStorage,
	env: WorkspaceEnv,
	organizationId: string,
	day: string,
	cutoff: string,
): Promise<NonNullable<OrganizationLogRetentionSummary["archive"]>> {
	const manifestKey = dayManifestKey(organizationId, day);
	const [from, until] = utcDayBounds(day);
	const bucket = (env as { R2_BUCKET?: R2Bucket }).R2_BUCKET;
	const verified = bucket
		? await verifyArchivedDay(sql, bucket, organizationId, day, cutoff).catch(
				() => null,
			)
		: null;
	const retained = sql
		.exec<{ checkpoints: number; records: number }>(
			"SELECT COUNT(*) AS checkpoints, COALESCE(SUM(record_count), 0) AS records FROM change_record_checkpoints WHERE sealed_at >= ? AND sealed_at < ?",
			from,
			until,
		)
		.one();
	const live = sql
		.exec<{ total: number; expired: number }>(
			"SELECT COUNT(*) AS total, COUNT(CASE WHEN r.recorded_at < ? THEN 1 END) AS expired FROM change_record_checkpoints c JOIN change_records r ON r.sequence BETWEEN c.first_sequence AND c.last_sequence WHERE c.sealed_at >= ? AND c.sealed_at < ?",
			cutoff,
			from,
			until,
		)
		.one();
	const indexed = new Map(
		sql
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
				range && range.first === firstRecordedAt && range.last >= lastRecordedAt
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
			eligible.length > 0 && covered === eligible.length && live.expired === 0,
	};
}

export async function readRetention(
	sql: SqlStorage,
	env: WorkspaceEnv,
	organizationId: string,
	query: OrganizationLogRetentionQuery,
): Promise<OrganizationLogRetentionSummary & { workspaceBuild: string }> {
	const now = Date.now();
	const observedAt = new Date(now).toISOString();
	const cutoff = new Date(now - RETENTION_MS).toISOString();
	const archive = query.archiveDay
		? await readRetentionArchive(
				sql,
				env,
				organizationId,
				query.archiveDay,
				cutoff,
			)
		: null;
	const [from, until] = utcDayBounds(query.recordDay);
	const live = sql
		.exec<{ total: number; expired: number }>(
			"SELECT COUNT(*) AS total, COUNT(CASE WHEN recorded_at < ? THEN 1 END) AS expired FROM change_records WHERE recorded_at >= ? AND recorded_at < ?",
			cutoff,
			from,
			until,
		)
		.one();
	const keys = archivedManifestKeys(
		sql,
		from,
		until,
		MANIFEST_KEYS_PER_REPORT + 1,
	);
	return {
		store: "organization-log",
		workspaceBuild: env.GIT_SHA ?? "unknown",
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
	};
}
