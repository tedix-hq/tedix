import { sha256Hex } from "./hash.js";
import {
	type DsseEnvelope,
	IN_TOTO_STATEMENT_TYPE,
	isRecord,
	serializeStatement,
	signStatement,
	verifyStatementPayload,
} from "./seal-dsse.js";
import { HEX_64 } from "./seal-hash.js";

/**
 * The predicate type of a checkpoint. Tedix owns this URI; version 1 holds
 * exactly the fields of `CheckpointPredicate`.
 */
export const CHECKPOINT_PREDICATE_TYPE =
	"https://tedix.dev/attestations/change-record-checkpoint/v1";

/** Prefix of a checkpoint's subject name; the organization id follows it. */
export const CHECKPOINT_SUBJECT_PREFIX = "gateway-change-records/";

/** What a checkpoint states, besides its head chain hash (the subject). */
export interface CheckpointPredicate {
	organizationId: string;
	/** Sequence of the first record the checkpoint covers. */
	firstSequence: number;
	/** Sequence of the last record; its chain hash is the subject digest. */
	lastSequence: number;
	/** How many of the organization's records lie in the range. */
	recordCount: number;
	/** `checkpointDigest` of the organization's previous checkpoint. */
	previousCheckpointDigest: string | null;
	/**
	 * Chain hash of the record just before `firstSequence` (null for the
	 * ledger's first record). Lets a verifier check the range's first record
	 * after older records were deleted by retention.
	 */
	previousChainHash: string | null;
	/** When the checkpoint was made, as `Date.prototype.toISOString()`. */
	sealedAt: string;
}

export interface CheckpointStatement {
	_type: typeof IN_TOTO_STATEMENT_TYPE;
	subject: [{ name: string; digest: { sha256: string } }];
	predicateType: typeof CHECKPOINT_PREDICATE_TYPE;
	predicate: CheckpointPredicate;
}

/** A checkpoint as an export returns it. */
export interface CheckpointInput extends CheckpointPredicate {
	headChainHash: string;
	/** The signed statement, or null when the checkpoint was not signed. */
	envelope: DsseEnvelope | null;
}

/** Build the in-toto Statement v1 for a checkpoint. */
export function checkpointStatement(
	input: CheckpointPredicate & { headChainHash: string },
): CheckpointStatement {
	const { headChainHash, ...predicate } = input;
	if (!HEX_64.test(headChainHash))
		throw new TypeError("headChainHash must be 64 lowercase hex digits");
	return {
		_type: IN_TOTO_STATEMENT_TYPE,
		subject: [
			{
				name: `${CHECKPOINT_SUBJECT_PREFIX}${predicate.organizationId}`,
				digest: { sha256: headChainHash },
			},
		],
		predicateType: CHECKPOINT_PREDICATE_TYPE,
		predicate: {
			organizationId: predicate.organizationId,
			firstSequence: predicate.firstSequence,
			lastSequence: predicate.lastSequence,
			recordCount: predicate.recordCount,
			previousCheckpointDigest: predicate.previousCheckpointDigest,
			previousChainHash: predicate.previousChainHash,
			sealedAt: predicate.sealedAt,
		},
	};
}

/** The DSSE payload bytes: UTF-8 of the sorted-key JSON of the statement. */
export function serializeCheckpointStatement(
	statement: CheckpointStatement,
): Uint8Array<ArrayBuffer> {
	return serializeStatement(statement);
}

/**
 * SHA-256 hex of the payload bytes. The next checkpoint names it as
 * `previousCheckpointDigest`. Signed or not, it is computed the same way.
 */
export async function checkpointDigest(
	statement: CheckpointStatement,
): Promise<string> {
	return sha256Hex(serializeCheckpointStatement(statement));
}

/** Sign a checkpoint statement into a DSSE envelope with one signature. */
export async function signCheckpoint(
	statement: CheckpointStatement,
	privateKey: CryptoKey,
	keyId: string,
): Promise<DsseEnvelope> {
	return signStatement(statement, privateKey, keyId);
}

export type CheckpointVerification =
	| { ok: true; statement: CheckpointStatement; digest: string }
	| { ok: false; message: string };

function parseStatement(value: unknown): CheckpointStatement | null {
	if (!isRecord(value)) return null;
	if (value._type !== IN_TOTO_STATEMENT_TYPE) return null;
	if (value.predicateType !== CHECKPOINT_PREDICATE_TYPE) return null;
	const subject = value.subject;
	const predicate = value.predicate;
	if (!Array.isArray(subject) || subject.length !== 1 || !isRecord(predicate))
		return null;
	const [only] = subject as unknown[];
	if (!isRecord(only) || !isRecord(only.digest)) return null;
	const head = only.digest.sha256;
	const integer = (field: unknown) =>
		typeof field === "number" && Number.isSafeInteger(field) && field >= 0;
	const hexOrNull = (field: unknown) =>
		field === null || (typeof field === "string" && HEX_64.test(field));
	if (
		typeof head !== "string" ||
		!HEX_64.test(head) ||
		typeof predicate.organizationId !== "string" ||
		only.name !== `${CHECKPOINT_SUBJECT_PREFIX}${predicate.organizationId}` ||
		!integer(predicate.firstSequence) ||
		!integer(predicate.lastSequence) ||
		!integer(predicate.recordCount) ||
		!hexOrNull(predicate.previousCheckpointDigest) ||
		!hexOrNull(predicate.previousChainHash) ||
		typeof predicate.sealedAt !== "string"
	)
		return null;
	return checkpointStatement({
		organizationId: predicate.organizationId,
		firstSequence: predicate.firstSequence as number,
		lastSequence: predicate.lastSequence as number,
		recordCount: predicate.recordCount as number,
		previousCheckpointDigest: predicate.previousCheckpointDigest as
			| string
			| null,
		previousChainHash: predicate.previousChainHash as string | null,
		sealedAt: predicate.sealedAt,
		headChainHash: head,
	});
}

/** Parse and hash exactly the checkpoint payload bytes that passed verification. */
export async function verifyCheckpoint(
	envelope: DsseEnvelope,
	publicKey: CryptoKey,
): Promise<CheckpointVerification> {
	const verified = await verifyStatementPayload(envelope, publicKey);
	if (!verified.ok) return verified;
	const { payload } = verified;
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(payload));
	} catch {
		return { ok: false, message: "The payload is not JSON" };
	}
	const statement = parseStatement(parsed);
	if (!statement)
		return { ok: false, message: "The payload is not a checkpoint statement" };
	return { ok: true, statement, digest: await sha256Hex(payload) };
}
