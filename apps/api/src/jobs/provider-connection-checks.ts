import { gatewayEndpoint } from "@tedix/api-contract/utils/gateway-endpoint";
import { coreDb } from "@tedix/db/core-store/scope";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import {
	deferProviderConnectionCheck,
	listDueProviderConnectionChecks,
	saveProviderConnectionCheck,
} from "@tedix/db/queries/provider-connection-checks";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { probeGatewayConnection } from "../services/gateway-probe";
import { resolveGatewayHeaders } from "../services/provider-key-secrets";
import { bedrockKeyTestModel } from "../services/provider-key-test-models";
import { testProviderKey } from "../services/provider-key-test";
import { providerTestGuard } from "../services/provider-test-guard";
import { PlatformCronPathError } from "./platform-cron-receipts";

const DAY_MS = 24 * 60 * 60 * 1_000;
const BATCH_SIZE = 48;
const CONCURRENCY = 6;

export async function runProviderConnectionChecks(
	env: CloudflareEnv,
	scheduledTime: number,
) {
	const db = coreDb(env);
	// Use the cron minute so provider timestamp jitter doesn't skip a day.
	const minute = Math.floor(scheduledTime / 60_000) * 60_000;
	const checkedAt = new Date(minute).toISOString();
	const due = await listDueProviderConnectionChecks(
		db,
		new Date(minute - DAY_MS).toISOString(),
		// Look ahead one batch so skipped checks don't consume the tick's budget.
		2 * BATCH_SIZE,
	);
	const masterKey = env.SECRETS_MASTER_KEY;
	if (due.length && !masterKey)
		throw new Error("Provider checks require SECRETS_MASTER_KEY");
	const catalogBedrockModel = due.some(
		(candidate) =>
			candidate.provider.apiKey?.vendor === "aws-bedrock" &&
			!bedrockKeyTestModel(candidate.provider.models, undefined),
	)
		? (await getPublishedModelCatalog(db))?.entries.find(
				(entry) => entry.provider === "aws-bedrock",
			)?.modelId
		: undefined;

	async function check(candidate: (typeof due)[number]) {
		const { organizationId, providerId, provider } = candidate;
		const gateway = provider.gateway && gatewayEndpoint(provider.gateway);
		const key = provider.apiKey;
		const secretRef = gateway ? gateway.secretRef : key?.secretRef;
		if (!secretRef) {
			await deferProviderConnectionCheck(db, candidate, checkedAt);
			return;
		}
		const secret = await getOrgSecret(db, organizationId, secretRef);
		if (
			(secret?.id ?? null) !== candidate.secretId ||
			(secret?.updatedAt ?? null) !== candidate.secretUpdatedAt ||
			(secret ? String(secret.keyVersion) : null) !== candidate.secretVersion
		) {
			await deferProviderConnectionCheck(db, candidate, checkedAt);
			return;
		}
		let value: string | null;
		try {
			value = secret
				? await decryptSecret(masterKey, organizationId, secret.encryptedValue)
				: null;
		} catch (error) {
			console.error(
				JSON.stringify({
					event: "provider_connection_check.decrypt_failed",
					organizationId,
					providerId,
					exception: safeExceptionTopology(error),
				}),
			);
			await saveProviderConnectionCheck(db, candidate, {
				checkedAt,
				ok: false,
			});
			return false;
		}
		const guard = providerTestGuard({
			db,
			env,
			organizationId,
			providers: await getOrganizationProviders(db, organizationId),
			providerId,
		});
		let outcome: "ok" | "failed" | "refused" = "failed";
		if (value && gateway) {
			const model = Object.keys(provider.models).find(
				(slug) => !provider.models[slug]?.hidden,
			);
			const extra = await resolveGatewayHeaders(
				db,
				masterKey,
				organizationId,
				gateway.headerSecretRefs,
			);
			if (extra.ok)
				outcome = await probeGatewayConnection({
					baseUrl: gateway.baseUrl,
					apiKey: value,
					extraHeaders: extra.headers,
					model,
					providerId,
					guard,
				});
		} else if (value && key) {
			const result = await testProviderKey({
				apiKey: key,
				secret: value,
				model:
					key.vendor === "aws-bedrock"
						? bedrockKeyTestModel(provider.models, catalogBedrockModel)
						: undefined,
				connectionOnly: true,
				guard,
			});
			outcome = result.refused ? "refused" : result.ok ? "ok" : "failed";
		}
		// The guard didn't send a call, so keep the last result visible.
		if (outcome === "refused") {
			await deferProviderConnectionCheck(db, candidate, checkedAt);
			return "refused";
		}
		const ok = outcome === "ok";
		await saveProviderConnectionCheck(db, candidate, { checkedAt, ok });
		return ok;
	}

	const counts = { working: 0, error: 0, changed: 0, refused: 0 };
	const failures: unknown[] = [];
	let remaining = BATCH_SIZE;
	for (let start = 0; start < due.length && remaining > 0;) {
		const candidates = due.slice(
			start,
			start + Math.min(CONCURRENCY, remaining),
		);
		start += candidates.length;
		const batch = await Promise.allSettled(candidates.map(check));
		for (const result of batch) {
			if (result.status === "fulfilled" && result.value === undefined)
				counts.changed++;
			else if (result.status === "fulfilled" && result.value === "refused")
				counts.refused++;
			else {
				remaining--;
				if (result.status === "rejected") failures.push(result.reason);
				else if (result.value) counts.working++;
				else counts.error++;
			}
		}
	}
	if (failures.length)
		throw new PlatformCronPathError(failures, "Provider check failed", counts);
	return counts;
}
