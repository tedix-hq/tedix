import { decryptEnvelope, encryptEnvelope } from "./secrets-envelope";
import {
	deriveAppKey,
	deriveBrowserSignInKey,
	deriveCatalogAppKey,
	deriveOrgKey,
	deriveTediKey,
	splitMasterKeys,
} from "./secrets-key-derivation";

type DeriveKey = (
	masterKeyBase64: string,
	scopeId: string,
) => Promise<CryptoKey>;

async function decryptScopedSecret(
	deriveKey: DeriveKey,
	masterKeyBase64: string,
	scopeId: string,
	encryptedValue: string,
): Promise<string> {
	const keys = await Promise.all(
		splitMasterKeys(masterKeyBase64).map((masterKey) =>
			deriveKey(masterKey, scopeId),
		),
	);
	return decryptEnvelope(keys, encryptedValue);
}

export async function encryptSecret(
	masterKeyBase64: string,
	orgId: string,
	plaintext: string,
): Promise<string> {
	return encryptEnvelope(await deriveOrgKey(masterKeyBase64, orgId), plaintext);
}

export async function decryptSecret(
	masterKeyBase64: string,
	orgId: string,
	encryptedValue: string,
): Promise<string> {
	return decryptScopedSecret(
		deriveOrgKey,
		masterKeyBase64,
		orgId,
		encryptedValue,
	);
}

export async function encryptAppSecret(
	masterKeyBase64: string,
	appId: string,
	plaintext: string,
): Promise<string> {
	return encryptEnvelope(await deriveAppKey(masterKeyBase64, appId), plaintext);
}

export async function decryptAppSecret(
	masterKeyBase64: string,
	appId: string,
	encryptedValue: string,
): Promise<string> {
	return decryptScopedSecret(
		deriveAppKey,
		masterKeyBase64,
		appId,
		encryptedValue,
	);
}

export async function encryptTediSecret(
	masterKeyBase64: string,
	tediId: string,
	plaintext: string,
): Promise<string> {
	return encryptEnvelope(
		await deriveTediKey(masterKeyBase64, tediId),
		plaintext,
	);
}

export async function decryptTediSecret(
	masterKeyBase64: string,
	tediId: string,
	encryptedValue: string,
): Promise<string> {
	return decryptScopedSecret(
		deriveTediKey,
		masterKeyBase64,
		tediId,
		encryptedValue,
	);
}

/** Encrypt JSON-serialized scan auth headers for a catalog app. */
export async function encryptCatalogAppSecret(
	masterKeyBase64: string,
	catalogAppId: string,
	plaintext: string,
): Promise<string> {
	return encryptEnvelope(
		await deriveCatalogAppKey(masterKeyBase64, catalogAppId),
		plaintext,
	);
}

export async function decryptCatalogAppSecret(
	masterKeyBase64: string,
	catalogAppId: string,
	encryptedValue: string,
): Promise<string> {
	return decryptScopedSecret(
		deriveCatalogAppKey,
		masterKeyBase64,
		catalogAppId,
		encryptedValue,
	);
}

/** Encrypt a kept browser sign-in for one `organization:person:site`. */
export async function encryptBrowserSignIn(
	masterKeyBase64: string,
	scopeId: string,
	plaintext: string,
): Promise<string> {
	return encryptEnvelope(
		await deriveBrowserSignInKey(masterKeyBase64, scopeId),
		plaintext,
	);
}

export async function decryptBrowserSignIn(
	masterKeyBase64: string,
	scopeId: string,
	encryptedValue: string,
): Promise<string> {
	return decryptScopedSecret(
		deriveBrowserSignInKey,
		masterKeyBase64,
		scopeId,
		encryptedValue,
	);
}

/** Show only the last four characters of a secret in the UI. */
export function generateSecretHint(value: string): string {
	if (value.length <= 4) {
		return "...";
	}
	return `...${value.slice(-4)}`;
}
