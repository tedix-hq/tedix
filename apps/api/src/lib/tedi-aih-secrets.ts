import { getDescopeMcpServerClientSecret } from "@tedix/auth/aih-client";
import type { AihEnv } from "@tedix/auth/aih-config";
import { aihClientSecretNames } from "@tedix/auth/aih-token";
import type { DbClient } from "@tedix/db/client";
import {
	deleteTediSecret,
	getTediSecret,
	upsertTediSecret,
} from "@tedix/db/queries/tedi-secrets";
import {
	decryptTediSecret,
	encryptTediSecret,
} from "@tedix/db/utils/secrets-encryption";
import { timingSafeCompare } from "@tedix/db/utils/timing-safe-compare";

async function storeSecret(params: {
	db: DbClient;
	masterKey: string;
	tediId: string;
	name: string;
	value: string;
	createdBy?: string | null;
}) {
	const encrypted = await encryptTediSecret(
		params.masterKey,
		params.tediId,
		params.value,
	);
	await upsertTediSecret(
		params.db,
		params.tediId,
		params.name,
		encrypted,
		null,
		params.createdBy ?? null,
	);
}

export async function storeAihCredentials(params: {
	db: DbClient;
	masterKey: string;
	tediId: string;
	appSlug: string;
	mcpServerId: string;
	clientId: string;
	clientSecret: string;
	createdBy?: string | null;
}) {
	const appNames = aihClientSecretNames(params.appSlug);
	const resourceNames = aihClientSecretNames(params.mcpServerId);
	const secretPairs: Array<readonly [string, string]> = [
		[appNames.clientIdName, params.clientId],
		[appNames.clientSecretName, params.clientSecret],
		[resourceNames.clientIdName, params.clientId],
		[resourceNames.clientSecretName, params.clientSecret],
	];

	for (const [name, value] of secretPairs) {
		await storeSecret({
			db: params.db,
			masterKey: params.masterKey,
			tediId: params.tediId,
			name,
			value,
			createdBy: params.createdBy,
		});
	}

	return appNames;
}

async function deleteSecretByName(params: {
	db: DbClient;
	tediId: string;
	name: string;
}) {
	const secret = await getTediSecret(params.db, params.tediId, params.name);
	if (secret) {
		await deleteTediSecret(params.db, secret.id);
	}
}

export async function deleteAihCredentialSecrets(params: {
	db: DbClient;
	tediId: string;
	appSlug: string;
	mcpServerId: string;
}) {
	const appNames = aihClientSecretNames(params.appSlug);
	const resourceNames = aihClientSecretNames(params.mcpServerId);
	const names = [
		appNames.clientIdName,
		appNames.clientSecretName,
		resourceNames.clientIdName,
		resourceNames.clientSecretName,
	];

	for (const name of new Set(names)) {
		await deleteSecretByName({
			db: params.db,
			tediId: params.tediId,
			name,
		});
	}
}

export async function checkAihCredentialSecrets({
	env,
	db,
	masterKey,
	tediId,
	appSlug,
	mcpServerId,
	client,
}: {
	env: AihEnv;
	db: DbClient;
	masterKey: string;
	tediId: string;
	appSlug: string;
	mcpServerId: string;
	client: { id: string; clientId: string | null } | undefined;
}) {
	const appNames = aihClientSecretNames(appSlug);
	const resourceNames = aihClientSecretNames(mcpServerId);
	const [appClientId, appClientSecret, resourceClientId, resourceClientSecret] =
		await Promise.all([
			getTediSecret(db, tediId, appNames.clientIdName),
			getTediSecret(db, tediId, appNames.clientSecretName),
			getTediSecret(db, tediId, resourceNames.clientIdName),
			getTediSecret(db, tediId, resourceNames.clientSecretName),
		]);
	const secrets = {
		appClientId: Boolean(appClientId),
		appClientSecret: Boolean(appClientSecret),
		resourceClientId: Boolean(resourceClientId),
		resourceClientSecret: Boolean(resourceClientSecret),
	};
	const hasSecrets =
		secrets.appClientId &&
		secrets.appClientSecret &&
		secrets.resourceClientId &&
		secrets.resourceClientSecret;
	let credentialsMatch = false;
	let credentialsUnreadable = false;
	if (
		client?.clientId &&
		appClientId &&
		appClientSecret &&
		resourceClientId &&
		resourceClientSecret
	) {
		try {
			const [
				storedAppClientId,
				storedAppClientSecret,
				storedResourceClientId,
				storedResourceClientSecret,
				liveClientSecret,
			] = await Promise.all([
				decryptTediSecret(masterKey, tediId, appClientId.encryptedValue),
				decryptTediSecret(masterKey, tediId, appClientSecret.encryptedValue),
				decryptTediSecret(masterKey, tediId, resourceClientId.encryptedValue),
				decryptTediSecret(
					masterKey,
					tediId,
					resourceClientSecret.encryptedValue,
				),
				getDescopeMcpServerClientSecret(env, { id: client.id, mcpServerId }),
			]);
			credentialsMatch =
				timingSafeCompare(storedAppClientId, client.clientId) &&
				timingSafeCompare(storedResourceClientId, client.clientId) &&
				timingSafeCompare(storedAppClientSecret, liveClientSecret) &&
				timingSafeCompare(storedResourceClientSecret, liveClientSecret);
		} catch {
			credentialsUnreadable = true;
		}
	}
	return { secrets, hasSecrets, credentialsMatch, credentialsUnreadable };
}
