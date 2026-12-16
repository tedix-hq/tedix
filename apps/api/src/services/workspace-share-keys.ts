/** Fixed domain-separation key: the hash proves possession, it is not a secret. */
const SHARE_KEY_HMAC_KEY = "tedix.os.workspace-share-key.v1";

/** A random 128-bit key, base64url (22 characters). Never stored. */
export function generateWorkspaceShareKey(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

let hmacKey: Promise<CryptoKey> | null = null;

export async function hashWorkspaceShareKey(key: string): Promise<string> {
	hmacKey ??= crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(SHARE_KEY_HMAC_KEY),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const mac = await crypto.subtle.sign(
		"HMAC",
		await hmacKey,
		new TextEncoder().encode(key),
	);
	return [...new Uint8Array(mac)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}
