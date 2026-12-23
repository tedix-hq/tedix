import type {
	ModelUpgrade,
	OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { runnerChoiceEffort } from "@tedix/api-contract/schemas/runner-routing";
import {
	effectiveProviders,
	routeOffered,
	routeProvider,
} from "@tedix/api-contract/utils/runner-provider-resolution";
import { listEffectiveProviderModelRates } from "@tedix/db/queries/billing/provider-usage-prices";
import type { RoutingOutcomeSummary } from "@tedix/db/schema/routing-mode";
import type { BaseContext } from "../orpc";
import { readRoutingOutcomes } from "./tool-choice-outcomes";

type Rate = Awaited<ReturnType<typeof listEffectiveProviderModelRates>>[number];

function noPriceIncrease(
	rates: Rate[],
	account: string,
	from: string,
	to: string,
) {
	const single = (model: string) => {
		const id = model.split("/").at(-1);
		const rows = rates.filter((row) => {
			if (row.modelId !== id) return false;
			try {
				const scope = JSON.parse(row.deploymentScope);
				return (
					Array.isArray(scope) &&
					scope[0] === "aws-bedrock" &&
					scope[1] === account &&
					scope[3] === id
				);
			} catch {
				return false;
			}
		});
		const row = rows[0];
		return rows.length === 1 &&
			row?.inputTokenMin === 0 &&
			row.inputTokenMax === null
			? row
			: undefined;
	};
	const a = single(from),
		b = single(to);
	return (
		a &&
		b &&
		JSON.parse(a.deploymentScope)[2] === JSON.parse(b.deploymentScope)[2] &&
		b.inputMicrousdPerMillion <= a.inputMicrousdPerMillion &&
		b.outputMicrousdPerMillion <= a.outputMicrousdPerMillion &&
		b.cacheReadMicrousdPerMillion <= a.cacheReadMicrousdPerMillion &&
		b.cacheWriteMicrousdPerMillion <= a.cacheWriteMicrousdPerMillion
	);
}

export function upgradeStage(
	rows: Pick<
		RoutingOutcomeSummary,
		| "tool"
		| "model"
		| "rawAttempts"
		| "attempts"
		| "verifiedSuccesses"
		| "successes"
	>[],
	from: string,
	to: string,
): ModelUpgrade["stage"] {
	const stats = (id: string) => {
		let total = 0,
			verified = 0,
			successes = 0;
		for (const row of rows) {
			if (row.tool !== "t3" || row.model !== id) continue;
			total += row.rawAttempts ?? row.attempts;
			verified += row.verifiedSuccesses;
			successes += row.successes;
		}
		return {
			total,
			verified,
			failures: total - successes,
			rate: successes / Math.max(1, total),
		};
	};
	const prior = stats(from),
		next = stats(to);
	if (
		next.failures &&
		(next.total < 10 || next.rate < Math.max(0.9, prior.rate - 0.05))
	)
		return "held";
	if (next.verified >= 10) return "promoted";
	return next.verified >= 3 ? "limited" : "trial";
}

export async function runnerModelUpgrades(
	context: BaseContext,
	orgId: string,
	policy: OrganizationRunnerPolicy,
	inherited: boolean,
	available: string[],
) {
	const config = policy.modelUpgrades ?? {
		mode: inherited ? "automatic" : "pinned",
	};
	const result: ModelUpgrade[] = [];
	if (config.mode === "pinned" || !available.length) return result;
	const providers = effectiveProviders(policy);
	const routes = policy.routing.rules
		.flatMap((rule) => rule.routes)
		.filter((route) => route.executor === "t3");
	const configured = new Set(routes.map((route) => route.model));
	const now = Date.now();
	let outcomes: RoutingOutcomeSummary[] | null | undefined;
	let rates: Rate[] | undefined;
	for (const from of configured) {
		if (!from || !available.includes(from) || config.pinned?.includes(from))
			continue;
		const match =
			/^(.*\/(?:[a-z]+\.anthropic\.)?claude-(?:opus|sonnet|haiku|fable)-\d+-)(\d+)$/.exec(
				from,
			);
		if (!match) continue;
		const prefix = match[1]!;
		const versions = available
			.filter((id) => id.startsWith(prefix))
			.map((id) => id.slice(prefix.length))
			.filter((version) => /^(0|[1-9]\d{0,3})$/.test(version))
			.map(Number);
		const latest = Math.max(...versions);
		if (latest <= Number(match[2])) continue;
		const to = prefix + latest;
		if (configured.has(to) || config.pinned?.includes(to)) continue;
		const source = routeProvider(providers, { tool: "t3", model: from });
		if (
			!source ||
			source.id !== routeProvider(providers, { tool: "t3", model: to })?.id
		)
			continue;
		if (
			routes.some(
				(route) =>
					route.model === from &&
					![from, to].every((model) =>
						routeOffered(providers, {
							tool: "t3",
							model,
							effort: runnerChoiceEffort(route),
						}),
					),
			)
		)
			continue;
		if (
			policy.routing.tools?.t3?.menu?.some(
				(choice) =>
					choice.model === to ||
					(choice.model === from && choice.unitCost !== undefined),
			)
		)
			continue;
		if (config.mode === "approval" && config.approved?.[from] !== to) {
			result.push({ from, to, stage: "approval" });
			continue;
		}
		if (source.provider.kind !== "subscription") {
			const pool = source.provider.creditPool;
			if (
				!pool?.awsAccountId ||
				!pool.budget ||
				source.provider.priceList?.provider !== "aws-bedrock"
			)
				continue;
			rates ??= await listEffectiveProviderModelRates(context.db, {
				provider: "aws-bedrock",
				occurredAt: new Date(now).toISOString(),
			});
			if (!noPriceIncrease(rates, pool.awsAccountId, from, to)) continue;
		}
		if (outcomes === undefined)
			outcomes = await readRoutingOutcomes(
				context,
				{ orgId },
				{ now, budgetMs: 1000, requireRecent: true },
			);
		result.push({
			from,
			to,
			stage: outcomes ? upgradeStage(outcomes, from, to) : "held",
		});
	}
	return result;
}
