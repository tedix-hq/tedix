import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { DbClient } from "@tedix/db/client";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { denyProviderKey } from "./provider-key-admission-result";

/**
 * An own key's or gateway's saved secret, trimmed. `no_master_key` means this
 * server cannot decrypt any saved secret: a Tedix setup fault, not the
 * organization's key. `missing` means the secret is absent or empty.
 */
type KeySecret =
	| { kind: "value"; value: string }
	| { kind: "missing" }
	| { kind: "no_master_key" };

export async function readKeySecret(
	input: {
		db: DbClient;
		masterKey: string | undefined;
		organizationId: string;
	},
	key: { secretRef: string },
): Promise<KeySecret> {
	if (!input.masterKey) return { kind: "no_master_key" };
	const secret = await getOrgSecret(
		input.db,
		input.organizationId,
		key.secretRef,
	);
	const value = secret
		? (
				await decryptSecret(
					input.masterKey,
					input.organizationId,
					secret.encryptedValue,
				)
			).trim()
		: "";
	return value ? { kind: "value", value } : { kind: "missing" };
}

/** The secret's value, or empty when it cannot be used for any reason. */
export const keySecretValue = (secret: KeySecret) =>
	secret.kind === "value" ? secret.value : "";

export const unreadableKeyMessage = (name: string) =>
	`The ${name} key is missing or unreadable. Replace it on Settings > Providers.`;

/** For `no_master_key`: the server, not the saved key, is at fault. */
export const KEY_SECRETS_UNAVAILABLE_MESSAGE =
	"Tedix cannot read saved keys right now because of a problem on Tedix's side. Your saved key is unchanged; try again later.";

export const unreadableKey = (provider: Pick<RunnerProvider, "name">) =>
	denyProviderKey(
		"provider_key_unavailable",
		unreadableKeyMessage(provider.name),
	);

/**
 * Read the values of a gateway's extra headers from organization secrets.
 * Returns `ok: false` when one is missing or unreadable (its name comes back in
 * `missing`), so a call never leaves without a header the admin asked for.
 */
export async function resolveGatewayHeaders(
	db: DbClient,
	masterKey: string,
	organizationId: string,
	refs: Readonly<Record<string, string>>,
): Promise<
	{ ok: true; headers: Record<string, string> } | { ok: false; missing: string }
> {
	const headers: Record<string, string> = {};
	for (const [name, ref] of Object.entries(refs)) {
		const secret = await getOrgSecret(db, organizationId, ref);
		if (!secret) return { ok: false, missing: name };
		let decrypted: string;
		try {
			decrypted = await decryptSecret(
				masterKey,
				organizationId,
				secret.encryptedValue,
			);
		} catch (error) {
			console.error(
				JSON.stringify({
					event: "gateway_header_secret.decrypt_failed",
					organizationId,
					exception: safeExceptionTopology(error),
				}),
			);
			return { ok: false, missing: name };
		}
		const value = decrypted.replace(/[\r\n]/g, "").trim();
		if (!value) return { ok: false, missing: name };
		headers[name] = value;
	}
	return { ok: true, headers };
}
