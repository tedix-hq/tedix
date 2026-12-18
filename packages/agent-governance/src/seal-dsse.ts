import { serializeGovernanceValue, sha256Hex } from "./hash.js";

/** https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md */
export const IN_TOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1";

/** The DSSE payload type for an in-toto Statement. */
export const DSSE_PAYLOAD_TYPE = "application/vnd.in-toto+json";

const encoder = new TextEncoder();
const ED25519 = { name: "Ed25519" } as const;

export interface InTotoStatement {
	_type: typeof IN_TOTO_STATEMENT_TYPE;
	subject: Array<{ name: string; digest: { sha256: string } }>;
	predicateType: string;
	predicate: object;
}

/** https://github.com/secure-systems-lab/dsse/blob/master/envelope.md */
export interface DsseEnvelope {
	payloadType: string;
	/** Base64 of the serialized statement. */
	payload: string;
	signatures: Array<{ keyid: string; sig: string }>;
}

export interface SigningKey {
	privateKey: CryptoKey;
	publicKey: CryptoKey;
	/** Base64 of the public key in SubjectPublicKeyInfo (SPKI) DER form. */
	publicKeySpki: string;
	/** "sha256:" + SHA-256 hex of the SPKI bytes. */
	fingerprint: string;
}

/** Standard base64 (with padding). */
export function encodeBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/**
 * Standard or URL-safe base64, padded or not: DSSE verifiers must accept
 * both encodings.
 */
export function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
	const standard = value.replaceAll("-", "+").replaceAll("_", "/");
	const padded = standard.padEnd(Math.ceil(standard.length / 4) * 4, "=");
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** The DSSE payload bytes: UTF-8 of the sorted-key JSON of the statement. */
export function serializeStatement(
	statement: InTotoStatement,
): Uint8Array<ArrayBuffer> {
	return encoder.encode(serializeGovernanceValue(statement));
}

/**
 * DSSE v1 pre-authentication encoding:
 * "DSSEv1" SP LEN(type) SP type SP LEN(body) SP body, where LEN is the ASCII
 * decimal byte length with no leading zeros.
 */
export function preAuthenticationEncoding(
	payloadType: string,
	body: Uint8Array,
): Uint8Array<ArrayBuffer> {
	const type = encoder.encode(payloadType);
	const head = encoder.encode(
		`DSSEv1 ${type.length} ${payloadType} ${body.length} `,
	);
	const out = new Uint8Array(head.length + body.length);
	out.set(head, 0);
	out.set(body, head.length);
	return out;
}

/** Import an Ed25519 private key given as base64 PKCS#8 DER. */
export async function importSigningKey(
	pkcs8Base64: string,
): Promise<SigningKey> {
	const privateKey = await crypto.subtle.importKey(
		"pkcs8",
		decodeBase64(pkcs8Base64.trim()),
		ED25519,
		true,
		["sign"],
	);
	const jwk = await crypto.subtle.exportKey("jwk", privateKey);
	if (!("kty" in jwk) || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x)
		throw new TypeError("The signing key is not an Ed25519 key");
	const publicKey = await crypto.subtle.importKey(
		"jwk",
		{ kty: "OKP", crv: "Ed25519", x: jwk.x },
		ED25519,
		true,
		["verify"],
	);
	const spki = new Uint8Array(
		(await crypto.subtle.exportKey("spki", publicKey)) as ArrayBuffer,
	);
	return {
		privateKey,
		publicKey,
		publicKeySpki: encodeBase64(spki),
		fingerprint: `sha256:${await sha256Hex(spki)}`,
	};
}

/** Import an Ed25519 public key given as base64 SPKI DER. */
export async function importVerifyingKey(
	spkiBase64: string,
): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"spki",
		decodeBase64(spkiBase64.trim()),
		ED25519,
		true,
		["verify"],
	);
}

/** The same DSSE signer serves individual changes and ledger checkpoints. */
export async function signStatement(
	statement: InTotoStatement,
	privateKey: CryptoKey,
	keyId: string,
): Promise<DsseEnvelope> {
	const payload = serializeStatement(statement);
	const signature = await crypto.subtle.sign(
		ED25519,
		privateKey,
		preAuthenticationEncoding(DSSE_PAYLOAD_TYPE, payload),
	);
	return {
		payloadType: DSSE_PAYLOAD_TYPE,
		payload: encodeBase64(payload),
		signatures: [
			{ keyid: keyId, sig: encodeBase64(new Uint8Array(signature)) },
		],
	};
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Return exactly the bytes whose signature was verified. Any one valid
 * signature is enough; the unauthenticated `keyid` is not used to decide.
 */
export async function verifyStatementPayload(
	envelope: DsseEnvelope,
	publicKey: CryptoKey,
): Promise<
	| { ok: true; payload: Uint8Array<ArrayBuffer> }
	| { ok: false; message: string }
> {
	if (
		!isRecord(envelope) ||
		typeof envelope.payload !== "string" ||
		!Array.isArray(envelope.signatures)
	)
		return { ok: false, message: "The envelope is malformed" };
	if (envelope.payloadType !== DSSE_PAYLOAD_TYPE)
		return {
			ok: false,
			message: "The envelope's payload type is not supported",
		};
	let payload: Uint8Array<ArrayBuffer>;
	try {
		payload = decodeBase64(envelope.payload);
	} catch {
		return { ok: false, message: "The envelope's payload is not base64" };
	}
	const signed = preAuthenticationEncoding(envelope.payloadType, payload);
	for (const signature of envelope.signatures) {
		if (!isRecord(signature) || typeof signature.sig !== "string") continue;
		try {
			if (
				await crypto.subtle.verify(
					ED25519,
					publicKey,
					decodeBase64(signature.sig),
					signed,
				)
			) {
				return { ok: true, payload };
			}
		} catch {
			// A malformed signature is simply not a valid one.
		}
	}
	return { ok: false, message: "No signature verifies with the public key" };
}
