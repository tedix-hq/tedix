import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { tedixCreditsOff } from "@tedix/api-contract/utils/runner-provider-order";
import { trackCoreStoreWork } from "@tedix/db/core-store/scope";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import {
	JEV_MODEL,
	type JevQuestion,
	type JevResult,
} from "@tedix/workers-ai/jev";
import {
	planDecisionSources,
	type DecisionSource,
} from "./jev-decision-sources";
import { judgeOnSource, type JevJudgmentInput } from "./jev-judgment-source";
import { cooldownKey, inCooldown } from "./jev-timeout-cooldowns";
import {
	recordProviderTransitions,
	type ProviderTransition,
} from "./provider-key-admission";

/**
 * One decision on the organization's Providers: each planned source is
 * admitted in turn, and a source whose own refusal (key, spend limit,
 * residency, route) stops it moves the decision to the next one, written as
 * a provider.transition with the payer before and after. Each admitted
 * dispatch is sent once; receipt retries never replay inference.
 * Null, with `onUnavailable`, when no source serves the decision: callers
 * then keep their non-model behavior.
 *
 * A caller may stop waiting (a read cut at its deadline) while the paid call
 * still runs. The judgment is tracked on the request's core-store scope, so
 * its Postgres client stays open until the receipt write and its retries end.
 */
export function executeJevJudgment<Q extends Record<string, JevQuestion>>(
	input: JevJudgmentInput<Q>,
): Promise<JevResult<Q> | null> {
	const judgment = judge(input);
	trackCoreStoreWork(judgment.catch(() => undefined));
	return judgment;
}

async function judge<Q extends Record<string, JevQuestion>>(
	input: JevJudgmentInput<Q>,
): Promise<JevResult<Q> | null> {
	const { db, env, context, source, model, signal } = input;
	const transport = input.transport ?? env.JEV_TRANSPORT ?? "cloudflare";
	if (!context.organizationId || signal?.aborted) {
		input.onUnavailable?.(
			signal?.aborted ? "aborted_or_timeout" : "missing_organization",
		);
		return null;
	}
	const organizationId = context.organizationId;
	const cooldown = cooldownKey(organizationId, source, model, transport);
	if (inCooldown(cooldown, Date.now())) {
		console.info(
			`[jev-judgment] judgment skipped reason=skipped_recent_timeout source=${source}`,
		);
		input.onUnavailable?.("skipped_recent_timeout");
		return null;
	}
	const decisionModel = model ?? JEV_MODEL;
	let policy: OrganizationRunnerPolicy | null;
	try {
		policy = (await getOrganizationRunnerPolicy(db, organizationId)) ?? null;
	} catch {
		// Without the organization's Providers nothing may decide who pays.
		console.warn(
			`[jev-judgment] judgment unavailable reason=providers_unavailable source=${source}`,
		);
		input.onUnavailable?.("providers_unavailable");
		return null;
	}
	const sources = planDecisionSources(
		policy,
		transport === "direct" ? JEV_MODEL : decisionModel,
	);
	if (sources.length === 0) {
		const reason = tedixCreditsOff(policy)
			? "billing_tedix_credits_off"
			: "billing_model_route_unavailable";
		console.info(
			`[jev-judgment] judgment unavailable reason=${reason} source=${source}`,
		);
		input.onUnavailable?.(reason);
		return null;
	}
	const decisionId = crypto.randomUUID();
	const transitions: ProviderTransition[] = [];
	const payer = (planned: DecisionSource) =>
		planned.kind === "api_key" ? ("tenant" as const) : ("tedix" as const);
	try {
		for (const [index, planned] of sources.entries()) {
			const next = sources[index + 1];
			const outcome = await judgeOnSource(input, planned, {
				transport,
				cooldown,
				moveOnDenial: next !== undefined,
			});
			if (outcome.kind === "done") return outcome.result;
			transitions.push({
				fromProvider: planned.id,
				toProvider: next!.id,
				fromPayer: payer(planned),
				toPayer: payer(next!),
				reason: outcome.code as ProviderTransition["reason"],
			});
		}
		return null;
	} finally {
		if (transitions.length)
			await recordProviderTransitions(db, {
				organizationId,
				idempotencyKey: `decision:${decisionId}`,
				model: decisionModel,
				transitions,
			}).catch(() =>
				console.warn("[jev-judgment] provider transition not recorded", {
					source,
				}),
			);
	}
}
