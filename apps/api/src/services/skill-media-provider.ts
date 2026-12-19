import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import { VENDOR_KEY_ORIGINS } from "@tedix/api-contract/schemas/provider-execution";
import type {
	SkillMediaKeyUsage,
	SkillMediaProviderAdmission,
	SkillMediaProviderAdmissionInput,
} from "@tedix/api-contract/schemas/skill-media-provider";
import {
	effectiveProviders,
	providerKeyPlan,
} from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	orderedProviders,
	tedixCreditsOff,
} from "@tedix/api-contract/utils/runner-provider-order";
import type { DbClient } from "@tedix/db/client";
import { OWN_KEY_SKILL_GATEWAY_ID } from "@tedix/db/queries/billing/provider-key-spend";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { estimateModelsDevCost } from "./models-dev-catalog";
import {
	keySecretValue,
	readKeySecret,
	unreadableKey,
} from "./provider-key-secrets";
import { keySpendLimitRefusal } from "./provider-key-spend-limit";
import {
	recordProviderTransitions,
	type ProviderTransition,
} from "./provider-transitions";

const GEMINI_API_ORIGIN = VENDOR_KEY_ORIGINS["google-ai-studio"];

/**
 * Who pays one Google model call of a skill, decided from the organization's
 * Providers before the call is sent.
 *
 * - An enabled own Google key (Gemini API) pays, in Providers source order;
 *   a key at its spend limit or unreadable moves the call to the next key.
 * - With no own Google key, Tedix's Vertex AI project pays, unless the
 *   organization switched Tedix credits off.
 * - When every own key fails, the call stops unless the organization allowed
 *   fallback to Tedix included.
 * - A pinned call (a poll or import of an operation started on a key) stays
 *   on that key, and is not refused for the key's spend limit: its cost was
 *   admitted when the operation started.
 */
export async function admitSkillMediaProvider(
	db: DbClient,
	masterKey: string | undefined,
	input: SkillMediaProviderAdmissionInput,
	now = Date.now(),
): Promise<SkillMediaProviderAdmission> {
	const policy = await getOrganizationRunnerPolicy(db, input.organizationId);
	const providers = Object.fromEntries(
		orderedProviders(effectiveProviders(policy), policy?.sourceOrder),
	);
	const plan = providerKeyPlan({
		providers,
		policy,
		vendor: "google",
		model: input.model,
		pin: input.pin,
		tedixAccount: true,
	});
	if (plan.pinProblem)
		return {
			allowed: false,
			code: "provider_key_unavailable",
			message: `This operation started on a key that cannot continue it: ${plan.pinProblem}. An organization owner can check it on Settings > Providers.`,
		};
	const transitions: ProviderTransition[] = [];
	let refused: Extract<SkillMediaProviderAdmission, { allowed: false }> | null =
		null;
	for (const [index, found] of plan.keys.entries()) {
		let denied = masterKey ? null : unreadableKey(found.provider);
		if (masterKey && !input.pin)
			denied = await keySpendLimitRefusal(
				{ db, organizationId: input.organizationId, now },
				providers,
				found,
			);
		let apiKey = "";
		if (masterKey && !denied) {
			try {
				apiKey = keySecretValue(
					await readKeySecret(
						{ db, masterKey, organizationId: input.organizationId },
						found.provider.apiKey!,
					),
				);
			} catch (error) {
				console.error(
					JSON.stringify({
						event: "skill_media_key_secret.decrypt_failed",
						organizationId: input.organizationId,
						providerKeyId: found.id,
						exception: safeExceptionTopology(error),
					}),
				);
			}
			if (apiKey.length < 8) denied = unreadableKey(found.provider);
		}
		if (!denied) {
			await recordMoves(db, input, transitions);
			return {
				allowed: true,
				payer: "tenant",
				providerKeyId: found.id,
				apiKey,
			};
		}
		const code = denied.response.code;
		refused ??= {
			allowed: false,
			code:
				code === "provider_spend_limit_reached"
					? code
					: "provider_key_unavailable",
			message:
				denied.response.message ?? "The Google key cannot run this call.",
		};
		const next = plan.keys[index + 1];
		if (next || plan.exhausted === "tedix")
			transitions.push({
				fromProvider: found.id,
				toProvider: next?.id ?? "tedix/google-vertex",
				fromPayer: "tenant",
				toPayer: next ? "tenant" : "tedix",
				reason: code,
			});
	}
	if (refused && plan.exhausted === "stop") {
		await recordMoves(db, input, transitions);
		return refused;
	}
	if (tedixCreditsOff(policy))
		return {
			allowed: false,
			code: "tedix_credits_off",
			message:
				"Your organization switched Tedix credits off, and no own Google key can run this call. An organization owner can add a Google key on Settings > Providers.",
		};
	await recordMoves(db, input, transitions);
	return { allowed: true, payer: "tedix" };
}

async function recordMoves(
	db: DbClient,
	input: SkillMediaProviderAdmissionInput,
	transitions: ProviderTransition[],
) {
	if (!transitions.length) return;
	await recordProviderTransitions(db, {
		organizationId: input.organizationId,
		idempotencyKey: `skill-media:${crypto.randomUUID()}`,
		model: input.model,
		transitions,
	});
}

/**
 * Write the ledger row of one skill call the organization's own Google key
 * paid. It carries no execution, so no Tedix credits move, and it counts
 * against that key's spend limit. Token calls are priced from models.dev;
 * per-second video calls stay unpriced usage evidence.
 */
export async function recordSkillMediaKeyUsage(
	db: DbClient,
	analytics: AnalyticsEngineDataset | undefined,
	usage: SkillMediaKeyUsage,
	now = Date.now(),
): Promise<void> {
	const inputTokens = usage.tokens?.inputTokens ?? 0;
	const outputTokens = usage.tokens?.outputTokens ?? 0;
	const tokens = {
		inputTokens,
		outputTokens,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
	};
	const estimate =
		usage.success && usage.tokens
			? await estimateModelsDevCost(
					db,
					{ providerOrigin: GEMINI_API_ORIGIN, modelId: usage.model },
					tokens,
				).catch(() => null)
			: null;
	const inserted = await insertCallCosts(db, [
		{
			id: crypto.randomUUID(),
			orgId: usage.organizationId,
			tediId: usage.tediId ?? null,
			gatewayLogId: `${OWN_KEY_SKILL_GATEWAY_ID}:${crypto.randomUUID()}`,
			gatewayId: OWN_KEY_SKILL_GATEWAY_ID,
			snapshotAt: new Date(now).toISOString(),
			model: usage.model,
			provider: "google-ai-studio",
			providerResource: null,
			providerBaseUrl: GEMINI_API_ORIGIN,
			deployment: usage.model,
			runId: usage.runId ?? null,
			workItemId: usage.workItemId ?? null,
			sessionType: usage.tediId ? "tedi" : "kernel",
			source: `${usage.providerKeyId}:skill`,
			usageKind: usage.usageKind ?? null,
			usageUnit: usage.usageUnit ?? null,
			usageQuantity:
				typeof usage.usageQuantity === "number" &&
				Number.isSafeInteger(usage.usageQuantity) &&
				usage.usageQuantity >= 0
					? usage.usageQuantity
					: null,
			...tokens,
			totalTokens: inputTokens + outputTokens,
			estimatedCostUsd: estimate?.costUsd ?? null,
			callDurationMs: usage.callDurationMs ?? null,
			// No execution: the organization's key paid, so no Tedix credits move.
			executionId: null,
			rateVersionId: estimate?.rateVersionId ?? null,
			costBasis: estimate ? "governed_estimate" : "unknown",
			costReason: estimate || !usage.success ? null : "missing_rate",
			sessionCount: 1,
			success: usage.success,
			cached: false,
			dataQuality: !usage.success
				? "quarantined_failed"
				: estimate
					? "ok"
					: "quarantined_no_pricing",
		},
	]);
	emitCallCostDataPoints(analytics, inserted.map(callCostAnalyticsEvent));
}
