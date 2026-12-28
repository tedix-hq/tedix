import type { WorkerMasterKeyFingerprint } from "@tedix/api-contract/contracts/secrets";
import { base64ToBytes, bytesToBase64 } from "./secrets-base64";

const ORG_INFO = new TextEncoder().encode("org-secrets");
const APP_INFO = new TextEncoder().encode("app-secrets");
const TEDI_INFO = new TextEncoder().encode("tedi-secrets");
const CATALOG_APP_INFO = new TextEncoder().encode("catalog-app-secrets");
const BROWSER_SIGN_IN_INFO = new TextEncoder().encode("browser-sign-in");
const MASTER_KEY_BYTES = 32;
const MASTER_KEY_FINGERPRINT_HEX_CHARS = 12;

/**
 * Split a `SECRETS_MASTER_KEY` value into ordered keys. The first key
 * encrypts new rows; older keys remain available to decrypt existing rows
 * until `scripts/secrets/rotate-master-key.ts` has re-encrypted them.
 */
export function splitMasterKeys(masterKeyBase64: string): string[] {
	const keys = masterKeyBase64
		.split(",")
		.map((key) => key.trim())
		.filter((key) => key.length > 0);
	if (keys.length === 0) {
		throw new Error("Master key is empty; expected one or more base64 keys");
	}
	return keys;
}

/** Report a short SHA-256 fingerprint per key in rotation order, without exposing key material. */
export async function masterKeyFingerprints(
	masterKeyValue: string,
): Promise<string[]> {
	const fingerprints: string[] = [];
	for (const key of splitMasterKeys(masterKeyValue)) {
		const keyBytes = decodeMasterKeyBytes(key);
		const digest = new Uint8Array(
			await crypto.subtle.digest("SHA-256", keyBytes),
		);
		fingerprints.push(
			Array.from(digest, (byte) => byte.toString(16).padStart(2, "0"))
				.join("")
				.slice(0, MASTER_KEY_FINGERPRINT_HEX_CHARS),
		);
	}
	return fingerprints;
}

/** Fingerprint one Worker's master key value; never throws and never echoes the value. */
export async function describeMasterKey(
	worker: string,
	masterKeyValue: string | undefined,
): Promise<WorkerMasterKeyFingerprint> {
	if (!masterKeyValue) return { worker, fingerprints: [], error: "unset" };
	try {
		return {
			worker,
			fingerprints: await masterKeyFingerprints(masterKeyValue),
		};
	} catch (error) {
		return {
			worker,
			fingerprints: [],
			error: error instanceof Error ? error.message : "malformed",
		};
	}
}

/** Check one Worker's entry in another Worker's fingerprint answer. */
export function isWorkerFingerprint(
	value: unknown,
): value is WorkerMasterKeyFingerprint {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.worker === "string" &&
		Array.isArray(record.fingerprints) &&
		record.fingerprints.every((entry) => typeof entry === "string") &&
		(record.error === undefined || typeof record.error === "string")
	);
}

function decodeMasterKeyBytes(
	masterKeyBase64: string,
): Uint8Array<ArrayBuffer> {
	let keyBytes: Uint8Array<ArrayBuffer>;
	try {
		keyBytes = base64ToBytes(masterKeyBase64);
	} catch (error) {
		throw new Error(
			"Master key is not valid base64. Generate with: openssl rand -base64 32",
			{ cause: error },
		);
	}
	if (keyBytes.length !== MASTER_KEY_BYTES) {
		throw new Error(
			`Master key must be 32 bytes, got ${keyBytes.length}. Generate with: openssl rand -base64 32`,
		);
	}
	return keyBytes;
}

// The scope ID is the HKDF salt; a distinct info value separates each scope.
async function deriveScopedKey(
	masterKeyBase64: string,
	scopeId: string,
	info: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> {
	const primaryKey = splitMasterKeys(masterKeyBase64)[0]!;
	const masterKey = await crypto.subtle.importKey(
		"raw",
		decodeMasterKeyBytes(primaryKey),
		"HKDF",
		false,
		["deriveKey"],
	);
	return crypto.subtle.deriveKey(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: new TextEncoder().encode(scopeId),
			info,
		},
		masterKey,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"],
	);
}

export function deriveOrgKey(
	masterKeyBase64: string,
	orgId: string,
): Promise<CryptoKey> {
	return deriveScopedKey(masterKeyBase64, orgId, ORG_INFO);
}

export function deriveAppKey(
	masterKeyBase64: string,
	appId: string,
): Promise<CryptoKey> {
	return deriveScopedKey(masterKeyBase64, appId, APP_INFO);
}

export function deriveTediKey(
	masterKeyBase64: string,
	tediId: string,
): Promise<CryptoKey> {
	return deriveScopedKey(masterKeyBase64, tediId, TEDI_INFO);
}

export function deriveCatalogAppKey(
	masterKeyBase64: string,
	catalogAppId: string,
): Promise<CryptoKey> {
	return deriveScopedKey(masterKeyBase64, catalogAppId, CATALOG_APP_INFO);
}

/** `scopeId` is the kept sign-in's `organization:person:site`. */
export function deriveBrowserSignInKey(
	masterKeyBase64: string,
	scopeId: string,
): Promise<CryptoKey> {
	return deriveScopedKey(masterKeyBase64, scopeId, BROWSER_SIGN_IN_INFO);
}

/** Generate a new base64 master key to store in Cloudflare Secrets Store. */
export function generateMasterKey(): string {
	const key = crypto.getRandomValues(new Uint8Array(MASTER_KEY_BYTES));
	return bytesToBase64(key);
}
