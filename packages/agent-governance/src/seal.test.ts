import { describe, expect, it } from "vite-plus/test";
import {
	type CheckpointInput,
	chainHash,
	encodeBase64,
	importSigningKey,
	recordDigest,
	type SealedRecordInput,
	sealRun,
	type SigningKey,
	verifyChain,
} from "./seal";

const ORG = "org-1";

async function throwawayKey(): Promise<SigningKey> {
	const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const pkcs8 = new Uint8Array(
		await crypto.subtle.exportKey("pkcs8", pair.privateKey),
	);
	return importSigningKey(encodeBase64(pkcs8));
}

function content(sequence: number) {
	return {
		id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
		recordedAt: new Date(Date.UTC(2026, 10, 18, 10, 0, sequence)).toISOString(),
		resource: "tool:send_example",
		operation: "send_example",
		actor: { id: "user-1", kind: "user", organizationId: ORG },
		source: { surface: "mcp_gateway" },
		decision: {
			verdict: "allow",
			gate: "tool_scope",
			reason: "allowed",
			riskTier: "bounded_write",
			blastRadius: "single_resource",
		},
		outcome: "applied",
		argsHash: `hash-${sequence}`,
	};
}

/**
 * Seal `sequences` in runs of `runSize`, as the sealer does, and return the
 * export: records with their seal fields and the signed checkpoints.
 */
async function ledger(
	sequences: number[],
	runSize: number,
	key: SigningKey | null,
) {
	const records: SealedRecordInput[] = [];
	const checkpoints: CheckpointInput[] = [];
	let previousChainHash: string | null = null;
	let previousCheckpointDigest: string | null = null;
	for (let start = 0; start < sequences.length; start += runSize) {
		const run = sequences
			.slice(start, start + runSize)
			.map((sequence) => ({ ...content(sequence), sequence }));
		const { seals, checkpoint } = await sealRun({
			organizationId: ORG,
			records: run,
			previousChainHash,
			previousCheckpointDigest,
			sealedAt: new Date(Date.UTC(2026, 10, 18, 11, start)).toISOString(),
			signer: key ? { privateKey: key.privateKey, keyId: "key-1" } : undefined,
		});
		run.forEach((record, i) => {
			const seal = seals[i];
			if (!seal) throw new Error("missing seal");
			records.push({ ...record, ...seal });
		});
		const { digest, ...stored } = checkpoint;
		checkpoints.push(stored);
		previousChainHash = checkpoint.headChainHash;
		previousCheckpointDigest = digest;
	}
	return { records, checkpoints };
}

// Global sequences: other organizations' records sit between these.
const SEQUENCES = [3, 4, 7, 8, 9, 12, 15, 16, 20];

describe("verifyChain", () => {
	it("fails at the record whose field was altered", async () => {
		const key = await throwawayKey();
		const { records, checkpoints } = await ledger(SEQUENCES, 4, key);
		const altered = records.map((record) =>
			record.sequence === 8 ? { ...record, outcome: "denied" } : record,
		);
		expect(
			await verifyChain({
				records: altered,
				checkpoints,
				publicKey: key.publicKey,
			}),
		).toMatchObject({ ok: false, reason: "digest", sequence: 8 });

		// Re-sealing the altered record and everything after it still fails:
		// the chain no longer reaches the signed head.
		const resealed = [...altered];
		let previous = resealed[2]?.chainHash ?? null;
		for (let i = 3; i < resealed.length; i += 1) {
			const record = resealed[i] as SealedRecordInput;
			const digest = await recordDigest(record);
			const link = await chainHash(previous, record.sequence, digest);
			resealed[i] = { ...record, recordDigest: digest, chainHash: link };
			previous = link;
		}
		expect(
			await verifyChain({
				records: resealed,
				checkpoints,
				publicKey: key.publicKey,
			}),
		).toMatchObject({ ok: false, reason: "checkpoint", sequence: 8 });
	});

	it("rejects a checkpoint signed with another key", async () => {
		const key = await throwawayKey();
		const other = await throwawayKey();
		const { records, checkpoints } = await ledger(SEQUENCES, 4, key);
		const forged = await ledger(SEQUENCES, 4, other);
		const mixed = [
			checkpoints[0] as CheckpointInput,
			forged.checkpoints[1] as CheckpointInput,
			checkpoints[2] as CheckpointInput,
		];
		expect(
			await verifyChain({
				records,
				checkpoints: mixed,
				publicKey: key.publicKey,
			}),
		).toMatchObject({ ok: false, reason: "signature", sequence: 9 });
		// Unsigned checkpoints are refused unless the caller allows them.
		const unsigned = await ledger(SEQUENCES, 4, null);
		expect(
			await verifyChain({ ...unsigned, publicKey: key.publicKey }),
		).toMatchObject({ ok: false, reason: "signature", sequence: 3 });
		expect(
			await verifyChain({ ...unsigned, publicKey: null, allowUnsigned: true }),
		).toMatchObject({ ok: true, recordsVerified: 9 });
		// A stored column that disagrees with its signed statement fails.
		const tampered = checkpoints.map((checkpoint, i) =>
			i === 1 ? { ...checkpoint, recordCount: 5 } : checkpoint,
		);
		expect(
			await verifyChain({
				records,
				checkpoints: tampered,
				publicKey: key.publicKey,
			}),
		).toMatchObject({ ok: false, reason: "checkpoint", sequence: 9 });
	});
});
