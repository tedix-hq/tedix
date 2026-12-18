/**
 * Tamper evidence for an append-only change ledger, using existing open
 * formats so a third party can check an export offline with a public key.
 *
 * - Every record gets a digest of its content and a chain hash that links it
 *   to the record before it in the same organization's ledger.
 * - A checkpoint covers a contiguous run of records. It is an in-toto
 *   Statement v1 whose subject digest is the chain hash of the run's last
 *   record:
 *   https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md
 * - A checkpoint is signed in a DSSE envelope with Ed25519. The signature is
 *   over the DSSE pre-authentication encoding (PAE):
 *   https://github.com/secure-systems-lab/dsse/blob/master/protocol.md
 *   https://github.com/secure-systems-lab/dsse/blob/master/envelope.md
 *
 * Plain TypeScript and Web Crypto only.
 */

import {
	type CheckpointInput,
	type CheckpointPredicate,
	type CheckpointStatement,
	checkpointDigest,
	checkpointStatement,
	signCheckpoint,
	verifyCheckpoint,
} from "./seal-checkpoint.js";
import { chainHash, recordDigest } from "./seal-hash.js";

export {
	CHECKPOINT_PREDICATE_TYPE,
	CHECKPOINT_SUBJECT_PREFIX,
	type CheckpointInput,
	type CheckpointPredicate,
	type CheckpointStatement,
	type CheckpointVerification,
	checkpointDigest,
	checkpointStatement,
	serializeCheckpointStatement,
	signCheckpoint,
	verifyCheckpoint,
} from "./seal-checkpoint.js";
export {
	DSSE_PAYLOAD_TYPE,
	type DsseEnvelope,
	IN_TOTO_STATEMENT_TYPE,
	type InTotoStatement,
	type SigningKey,
	decodeBase64,
	encodeBase64,
	importSigningKey,
	importVerifyingKey,
	preAuthenticationEncoding,
	signStatement,
} from "./seal-dsse.js";
export {
	CHAIN_HASH_DOMAIN,
	GENESIS_CHAIN_HASH,
	SEAL_FIELDS,
	chainHash,
	recordDigest,
} from "./seal-hash.js";

export interface SealRunParams {
	organizationId: string;
	/** The next records of the ledger, in ascending sequence order. */
	records: ReadonlyArray<
		Readonly<Record<string, unknown>> & { sequence: number }
	>;
	/** Chain hash of the record before the first one; null at the start. */
	previousChainHash: string | null;
	/** Digest of the organization's latest checkpoint; null for the first. */
	previousCheckpointDigest: string | null;
	sealedAt: string;
	/** Sign the checkpoint when given; otherwise it is left unsigned. */
	signer?: { privateKey: CryptoKey; keyId: string };
}

export interface SealRunResult {
	seals: Array<{ sequence: number; recordDigest: string; chainHash: string }>;
	checkpoint: CheckpointInput & { digest: string };
}

/**
 * Seal the next run of an organization's records: digest and chain each one
 * from `previousChainHash`, then build (and, with a signer, sign) the one
 * checkpoint that covers the run.
 */
export async function sealRun(params: SealRunParams): Promise<SealRunResult> {
	const first = params.records[0];
	const last = params.records.at(-1);
	if (!first || !last) throw new TypeError("A run needs at least one record");
	const seals: SealRunResult["seals"] = [];
	let previous = params.previousChainHash;
	for (const record of params.records) {
		const digest = await recordDigest(record);
		const link = await chainHash(previous, record.sequence, digest);
		seals.push({
			sequence: record.sequence,
			recordDigest: digest,
			chainHash: link,
		});
		previous = link;
	}
	const predicate: CheckpointPredicate & { headChainHash: string } = {
		organizationId: params.organizationId,
		firstSequence: first.sequence,
		lastSequence: last.sequence,
		recordCount: params.records.length,
		previousCheckpointDigest: params.previousCheckpointDigest,
		previousChainHash: params.previousChainHash,
		sealedAt: params.sealedAt,
		headChainHash: previous as string,
	};
	const statement = checkpointStatement(predicate);
	return {
		seals,
		checkpoint: {
			...predicate,
			envelope: params.signer
				? await signCheckpoint(
						statement,
						params.signer.privateKey,
						params.signer.keyId,
					)
				: null,
			digest: await checkpointDigest(statement),
		},
	};
}

/** A record as an export returns it: content plus the seal fields. */
export interface SealedRecordInput {
	sequence: number;
	recordDigest: string | null;
	chainHash: string | null;
	[field: string]: unknown;
}

export type ChainFailureReason =
	/** Records are not in strictly ascending sequence order. */
	| "order"
	/** A record's content does not match its stored digest. */
	| "digest"
	/** A record's chain hash does not follow from the record before it. */
	| "link"
	/** A checkpoint says more records lie in its range than the export has. */
	| "gap"
	/** A checkpoint is unsigned, or its signature does not verify. */
	| "signature"
	/** Checkpoints do not link up, or disagree with the records they cover. */
	| "checkpoint"
	/** A record a checkpoint covers carries no seal. */
	| "unsealed";

export type ChainVerification =
	| {
			ok: true;
			/** Records whose digest and link were checked. */
			recordsVerified: number;
			/** Checkpoints whose signature (or, if allowed, statement) was checked. */
			checkpointsVerified: number;
			/** Chain hash of the last sealed record, if any. */
			headChainHash: string | null;
			/** Sealed records after the last checkpoint: linked, not yet signed. */
			uncheckpointedRecords: number;
			/** Records at the end of the export that are not sealed yet. */
			unsealedRecords: number;
	  }
	| {
			ok: false;
			reason: ChainFailureReason;
			/**
			 * Where verification stopped. For a gap, the first record whose link
			 * is broken by the missing record, or the checkpoint's last sequence
			 * when the missing records end the range.
			 */
			sequence: number | null;
			message: string;
	  };

export interface VerifyChainParams {
	/** One organization's records, in ascending sequence order. */
	records: readonly SealedRecordInput[];
	/**
	 * Checkpoints covering the records, in any order. Checkpoints that end
	 * before the first record (for example the one just before a mid-chain
	 * export) are checked for signature and linkage only.
	 */
	checkpoints: readonly CheckpointInput[];
	/**
	 * The Ed25519 public key the checkpoints must be signed with. Obtain it
	 * out of band: a key read from the same place as the export proves
	 * nothing about who signed it.
	 */
	publicKey: CryptoKey | null;
	/**
	 * Chain hash of the record just before the first exported record. Needed
	 * only when no checkpoint gives it; when one does, they must agree.
	 */
	startingChainHash?: string | null;
	/** Accept unsigned checkpoints (envelope null) for chain-only checks. */
	allowUnsigned?: boolean;
}

function fail(
	reason: ChainFailureReason,
	sequence: number | null,
	message: string,
): ChainVerification {
	return { ok: false, reason, sequence, message };
}

function samePredicate(
	statement: CheckpointStatement,
	checkpoint: CheckpointInput,
): boolean {
	const p = statement.predicate;
	return (
		p.organizationId === checkpoint.organizationId &&
		p.firstSequence === checkpoint.firstSequence &&
		p.lastSequence === checkpoint.lastSequence &&
		p.recordCount === checkpoint.recordCount &&
		p.previousCheckpointDigest === checkpoint.previousCheckpointDigest &&
		p.previousChainHash === checkpoint.previousChainHash &&
		p.sealedAt === checkpoint.sealedAt &&
		statement.subject[0].digest.sha256 === checkpoint.headChainHash
	);
}

/**
 * Verify an exported run of one organization's records against its
 * checkpoints. Checks, in sequence order: each checkpoint's signature and its
 * link to the previous checkpoint; that each checkpoint from the first record
 * on has exactly `recordCount` records in its range; each record's digest and
 * chain link; and that the last record of each checkpoint has the signed head
 * chain hash. Returns the first failure.
 */
export async function verifyChain(
	params: VerifyChainParams,
): Promise<ChainVerification> {
	const { records } = params;
	for (let i = 1; i < records.length; i += 1) {
		const current = records[i] as SealedRecordInput;
		const previous = records[i - 1] as SealedRecordInput;
		if (current.sequence <= previous.sequence)
			return fail(
				"order",
				current.sequence,
				`Record ${current.sequence} follows record ${previous.sequence}`,
			);
	}

	const checkpoints = [...params.checkpoints].sort(
		(a, b) => a.lastSequence - b.lastSequence,
	);
	let index = 0;
	let chain: string | null | undefined;
	let recordsVerified = 0;
	let checkpointsVerified = 0;
	let previousCheckpoint:
		| { statement: CheckpointStatement; digest: string }
		| undefined;

	const verifyRecord = async (
		record: SealedRecordInput,
		previousChain: string | null,
		short: boolean,
	): Promise<ChainVerification | string> => {
		if (record.recordDigest === null || record.chainHash === null)
			return fail(
				"unsealed",
				record.sequence,
				`Record ${record.sequence} is covered by a checkpoint but not sealed`,
			);
		const digest = await recordDigest(record);
		if (digest !== record.recordDigest)
			return fail(
				"digest",
				record.sequence,
				`Record ${record.sequence} does not match its digest`,
			);
		const link = await chainHash(previousChain, record.sequence, digest);
		if (link !== record.chainHash)
			return short
				? fail(
						"gap",
						record.sequence,
						`A record is missing before record ${record.sequence}`,
					)
				: fail(
						"link",
						record.sequence,
						`Record ${record.sequence} does not link to the record before it`,
					);
		recordsVerified += 1;
		return link;
	};

	for (const checkpoint of checkpoints) {
		let statement: CheckpointStatement;
		let digest: string;
		if (checkpoint.envelope) {
			if (!params.publicKey)
				return fail(
					"signature",
					checkpoint.firstSequence,
					"No public key was given to check signed checkpoints",
				);
			const verified = await verifyCheckpoint(
				checkpoint.envelope,
				params.publicKey,
			);
			if (!verified.ok)
				return fail(
					"signature",
					checkpoint.firstSequence,
					`Checkpoint ending at ${checkpoint.lastSequence}: ${verified.message}`,
				);
			statement = verified.statement;
			digest = verified.digest;
			if (!samePredicate(statement, checkpoint))
				return fail(
					"checkpoint",
					checkpoint.firstSequence,
					`Checkpoint ending at ${checkpoint.lastSequence} differs from its signed statement`,
				);
		} else {
			if (!params.allowUnsigned)
				return fail(
					"signature",
					checkpoint.firstSequence,
					`Checkpoint ending at ${checkpoint.lastSequence} is not signed`,
				);
			statement = checkpointStatement(checkpoint);
			digest = await checkpointDigest(statement);
		}
		const p = statement.predicate;
		const head = statement.subject[0].digest.sha256;
		if (p.firstSequence > p.lastSequence || p.recordCount < 1)
			return fail(
				"checkpoint",
				p.firstSequence,
				`Checkpoint ending at ${p.lastSequence} has an impossible range`,
			);
		if (previousCheckpoint) {
			const before = previousCheckpoint.statement;
			if (
				p.organizationId !== before.predicate.organizationId ||
				p.firstSequence <= before.predicate.lastSequence ||
				p.previousCheckpointDigest !== previousCheckpoint.digest ||
				p.previousChainHash !== before.subject[0].digest.sha256
			)
				return fail(
					"checkpoint",
					p.firstSequence,
					`Checkpoint ending at ${p.lastSequence} does not follow the checkpoint ending at ${before.predicate.lastSequence}`,
				);
		}
		checkpointsVerified += 1;
		previousCheckpoint = { statement, digest };

		// Context: a checkpoint that ends before the first exported record.
		const first = records[0];
		if (index === 0 && (!first || p.lastSequence < first.sequence)) continue;

		if (chain === undefined) {
			if (
				params.startingChainHash !== undefined &&
				params.startingChainHash !== p.previousChainHash
			)
				return fail(
					"checkpoint",
					p.firstSequence,
					"The starting chain hash disagrees with the first checkpoint",
				);
			chain = p.previousChainHash;
		}
		const covered: SealedRecordInput[] = [];
		while (index < records.length) {
			const record = records[index] as SealedRecordInput;
			if (record.sequence > p.lastSequence) break;
			if (record.sequence < p.firstSequence)
				return fail(
					"checkpoint",
					record.sequence,
					`Record ${record.sequence} is not covered by any checkpoint`,
				);
			covered.push(record);
			index += 1;
		}
		if (covered.length > p.recordCount)
			return fail(
				"checkpoint",
				p.lastSequence,
				`Checkpoint ending at ${p.lastSequence} covers ${p.recordCount} records but ${covered.length} were exported`,
			);
		const short = covered.length < p.recordCount;
		for (const record of covered) {
			const result = await verifyRecord(record, chain, short);
			if (typeof result !== "string") return result;
			chain = result;
		}
		// Every link held, so the missing records end the range.
		if (short)
			return fail(
				"gap",
				p.lastSequence,
				`Checkpoint ending at ${p.lastSequence} covers ${p.recordCount} records but ${covered.length} were exported`,
			);
		if (chain !== head)
			return fail(
				"checkpoint",
				p.lastSequence,
				`The chain does not reach the signed head of the checkpoint ending at ${p.lastSequence}`,
			);
	}

	// Records after the last checkpoint: sealed ones still link; unsealed ones
	// must all come after the sealed ones.
	let uncheckpointedRecords = 0;
	let unsealedRecords = 0;
	if (chain === undefined)
		chain =
			params.startingChainHash !== undefined
				? params.startingChainHash
				: previousCheckpoint
					? previousCheckpoint.statement.subject[0].digest.sha256
					: null;
	for (; index < records.length; index += 1) {
		const record = records[index] as SealedRecordInput;
		if (record.chainHash === null && record.recordDigest === null) {
			unsealedRecords += 1;
			continue;
		}
		if (unsealedRecords > 0)
			return fail(
				"unsealed",
				record.sequence,
				`Record ${record.sequence} is sealed after a record that is not`,
			);
		const result = await verifyRecord(record, chain, false);
		if (typeof result !== "string") return result;
		chain = result;
		uncheckpointedRecords += 1;
	}
	return {
		ok: true,
		recordsVerified,
		checkpointsVerified,
		headChainHash: chain ?? null,
		uncheckpointedRecords,
		unsealedRecords,
	};
}
