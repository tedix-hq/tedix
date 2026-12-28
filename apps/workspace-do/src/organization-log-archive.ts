import {
	DAY_MANIFEST_FORMAT,
	type DayManifest,
	dayManifestKey,
	EVIDENCE_BUNDLE_FORMAT,
	type EvidenceBundle,
} from "@tedix/agent-governance/evidence";
import {
	type CheckpointInput,
	importVerifyingKey,
	verifyChain,
} from "@tedix/agent-governance/seal";
import type { GatewayChangeRecordCheckpointRow } from "@tedix/db/queries/durable-sqlite/organization-log-rpc";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	type CheckpointRow,
	checkpointInput,
	toCheckpoint,
	utcDayBounds,
} from "./organization-log-views";

/** Add one checkpoint to its day's manifest. The store is its only writer. */
export async function addToManifest(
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
export async function verifyArchivedDay(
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
