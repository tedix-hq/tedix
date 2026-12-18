import { hashValue, sha256Hex } from "./hash.js";

/** Fields that describe a record's place in the chain, never its content. */
export const SEAL_FIELDS = ["sequence", "recordDigest", "chainHash"] as const;

/**
 * The "previous chain hash" of the first record of an organization's ledger:
 * 64 zero hex digits.
 */
export const GENESIS_CHAIN_HASH = "0".repeat(64);

/** First line of the bytes hashed by `chainHash`; versions the layout. */
export const CHAIN_HASH_DOMAIN = "tedix.change-record-chain.v1";

export const HEX_64 = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

/**
 * SHA-256 hex of a record's content.
 *
 * The content is the record as a reader gets it back with the seal fields
 * removed: every field except `sequence`, `recordDigest` and `chainHash`.
 * For a gateway change record that is the stored change record body
 * (`resource`, `operation`, `actor`, `source`, `decision`, `outcome`,
 * `argsHash`, and `before`, `after`, `approval`, `undo`, `subject` when
 * present) plus `id` and `recordedAt`. `sequence` is left out because the chain hash binds
 * it. The bytes hashed are the UTF-8 of `serializeGovernanceValue(content)`:
 * sorted-key JSON, `undefined` members dropped.
 */
export async function recordDigest(
	record: Readonly<Record<string, unknown>>,
): Promise<string> {
	const content: Record<string, unknown> = { ...record };
	for (const field of SEAL_FIELDS) delete content[field];
	return hashValue(content);
}

/**
 * SHA-256 hex over the UTF-8 bytes of these four lines joined by "\n"
 * (0x0A), with no trailing newline:
 *
 *     tedix.change-record-chain.v1
 *     <previous chain hash: 64 lowercase hex, or GENESIS_CHAIN_HASH>
 *     <sequence: decimal, no sign, no leading zeros>
 *     <record digest: 64 lowercase hex>
 *
 * The hex fields have a fixed length and the sequence has no newline, so the
 * layout is unambiguous.
 */
export async function chainHash(
	previousChainHash: string | null,
	sequence: number,
	digest: string,
): Promise<string> {
	const previous = previousChainHash ?? GENESIS_CHAIN_HASH;
	if (!HEX_64.test(previous))
		throw new TypeError("previousChainHash must be 64 lowercase hex digits");
	if (!HEX_64.test(digest))
		throw new TypeError("recordDigest must be 64 lowercase hex digits");
	if (!Number.isSafeInteger(sequence) || sequence < 1)
		throw new TypeError("sequence must be a positive integer");
	return sha256Hex(
		encoder.encode(
			`${CHAIN_HASH_DOMAIN}\n${previous}\n${String(sequence)}\n${digest}`,
		),
	);
}
