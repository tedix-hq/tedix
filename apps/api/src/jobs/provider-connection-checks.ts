import { gatewayEndpoint } from "@tedix/api-contract/utils/gateway-endpoint";
import { coreDb } from "@tedix/db/core-store/scope";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import {
	listDueProviderConnectionChecks,
	saveProviderConnectionCheck,
} from "@tedix/db/queries/provider-connection-checks";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import { probeGatewayConnection } from "../services/gateway-probe";
import { resolveGatewayHeaders } from "../services/provider-key-admission";
import {
	bedrockKeyTestModel,
	testProviderKey,
} from "../services/provider-key-test";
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
		BATCH_SIZE,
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
		if (!secretRef) return;
		const secret = await getOrgSecret(db, organizationId, secretRef);
		if (
			(secret?.id ?? null) !== candidate.secretId ||
			(secret?.updatedAt ?? null) !== candidate.secretUpdatedAt ||
			(secret ? String(secret.keyVersion) : null) !== candidate.secretVersion
		)
			return; // The next tick checks the replacement.
		const value = secret
			? await decryptSecret(masterKey, organizationId, secret.encryptedValue)
			: null;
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
		// Residency or the spend limit kept the call from being sent: the last
		// result stands, and the next tick tries again.
		if (outcome === "refused") return "refused";
		const ok = outcome === "ok";
		await saveProviderConnectionCheck(db, candidate, { checkedAt, ok });
		return ok;
	}

	const counts = { working: 0, error: 0, changed: 0, refused: 0 };
	const failures: unknown[] = [];
	for (let start = 0; start < due.length; start += CONCURRENCY) {
		const batch = await Promise.allSettled(
			due.slice(start, start + CONCURRENCY).map(check),
		);
		for (const result of batch) {
			if (result.status === "rejected") failures.push(result.reason);
			else if (result.value === undefined) counts.changed++;
			else if (result.value === "refused") counts.refused++;
			else if (result.value) counts.working++;
			else counts.error++;
		}
	}
	if (failures.length)
		throw new PlatformCronPathError(failures, "Provider check failed", counts);
	return counts;
}
