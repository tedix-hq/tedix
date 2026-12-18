import {
	aihClientSecretNames,
	exchangeAihClientCredentials,
} from "@tedix/auth/aih-client";
import { getAllTediSecrets } from "@tedix/db/queries/tedi-secrets";
import { decryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import {
	getCachedAihToken,
	setCachedAihToken,
} from "../../lib/aih-token-cache";
import type { BaseContext } from "../orpc";

const JWT_CACHE_MARGIN = 0.8;

export async function getOrExchangeAihToken(params: {
	context: BaseContext;
	tediId: string;
	mcpServerId: string;
	serverUrl: string;
	clientId: string;
	clientSecret: string;
	credentialVersion?: string | null;
	now: number;
}): Promise<{ token: string; expiresAt: number }> {
	const cached = getCachedAihToken(params);
	if (cached) {
		return cached;
	}

	const { accessToken, expiresIn } = await exchangeAihClientCredentials(
		params.context.env,
		params.serverUrl,
		params.clientId,
		params.clientSecret,
	);

	const expiresAt = params.now + expiresIn * 1000 * JWT_CACHE_MARGIN;
	const entry = { token: accessToken, expiresAt };
	setCachedAihToken(params, entry);

	return entry;
}

async function resolveSecretRecord(params: {
	masterKey: string;
	tediId: string;
	secrets: Awaited<ReturnType<typeof getAllTediSecrets>>;
	name: string;
}): Promise<{ value: string; updatedAt: string } | null> {
	const row = params.secrets.find((secret) => secret.name === params.name);
	if (!row) return null;
	return {
		value: await decryptTediSecret(
			params.masterKey,
			params.tediId,
			row.encryptedValue,
		),
		updatedAt: row.updatedAt,
	};
}

export async function resolveAihClientCredentials(params: {
	masterKey: string;
	tediId: string;
	secrets: Awaited<ReturnType<typeof getAllTediSecrets>>;
	appSlug: string | null;
	mcpServerId: string;
}): Promise<{
	clientId: string;
	clientSecret: string;
	credentialVersion: string;
} | null> {
	const candidates = [params.appSlug, params.mcpServerId].filter(
		(candidate): candidate is string => !!candidate,
	);

	for (const candidate of candidates) {
		const names = aihClientSecretNames(candidate);
		const clientId = await resolveSecretRecord({
			masterKey: params.masterKey,
			tediId: params.tediId,
			secrets: params.secrets,
			name: names.clientIdName,
		});
		const clientSecret = await resolveSecretRecord({
			masterKey: params.masterKey,
			tediId: params.tediId,
			secrets: params.secrets,
			name: names.clientSecretName,
		});
		if (clientId && clientSecret) {
			return {
				clientId: clientId.value,
				clientSecret: clientSecret.value,
				credentialVersion: `${clientId.updatedAt}:${clientSecret.updatedAt}`,
			};
		}
	}

	return null;
}
