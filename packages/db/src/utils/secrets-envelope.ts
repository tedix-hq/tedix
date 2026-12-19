import { base64ToBytes, bytesToBase64 } from "./secrets-base64";

const ALGORITHM = "AES-GCM";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

/** Store an AES-GCM envelope as base64(iv[12] + ciphertext + authTag[16]). */
export async function encryptEnvelope(
	key: CryptoKey,
	plaintext: string,
): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
	const plaintextBytes = new TextEncoder().encode(plaintext);
	const ciphertext = await crypto.subtle.encrypt(
		{ name: ALGORITHM, iv },
		key,
		plaintextBytes,
	);
	const combined = new Uint8Array(iv.length + ciphertext.byteLength);
	combined.set(iv, 0);
	combined.set(new Uint8Array(ciphertext), iv.length);
	return bytesToBase64(combined);
}

/** Try the primary key first; AES-GCM authentication rejects wrong keys. */
export async function decryptEnvelope(
	keys: CryptoKey[],
	encryptedValue: string,
): Promise<string> {
	const combined = base64ToBytes(encryptedValue);
	if (combined.length < IV_LENGTH + AUTH_TAG_LENGTH) {
		throw new Error("Invalid encrypted value: too short");
	}
	const iv = combined.slice(0, IV_LENGTH);
	const ciphertext = combined.slice(IV_LENGTH);

	let lastError: unknown;
	for (const key of keys) {
		try {
			const plaintextBytes = await crypto.subtle.decrypt(
				{ name: ALGORITHM, iv },
				key,
				ciphertext,
			);
			return new TextDecoder().decode(plaintextBytes);
		} catch (error) {
			lastError = error;
		}
	}
	throw new Error(
		`Unable to decrypt with any of the ${String(keys.length)} configured master key(s)`,
		{ cause: lastError },
	);
}
