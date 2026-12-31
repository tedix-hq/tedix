import {
	laneRouteUnpriced,
	type LaneExecutionPolicy,
} from "@tedix/api-contract/schemas/lane-execution";
import type { RoutingDecisionDetail } from "@tedix/api-contract/schemas/routing-mode";
import type { RoutingProfile } from "@tedix/api-contract/schemas/routing-profile";
import {
	resolveAttemptPricing,
	type AttemptPricing,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import type { CreditPoolReading } from "@tedix/api-contract/schemas/runner-providers";
import {
	runnerChoiceEffort,
	type RunnerCapability,
	type RoutingTier,
} from "@tedix/api-contract/schemas/runner-routing";
import type {
	ChooseWorkToolInput,
	RouteReason,
} from "@tedix/api-contract/schemas/work-tool-choice";
import { creditPoolReading } from "@tedix/api-contract/utils/credit-pool-pacing";
import {
	type ChoiceAllowance,
	forecastSurplus,
} from "@tedix/api-contract/utils/routing-allowance";
import { routeRefMatches } from "@tedix/api-contract/utils/routing-profile";
import { vendorModelName } from "@tedix/api-contract/utils/routing-route";
import {
	routeCreditPoolId,
	routeOffered,
	routeProvider,
} from "@tedix/api-contract/utils/runner-provider-resolution";
import type { RoutingOutcomeSummary } from "@tedix/db/schema/routing-mode";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	type priceLaneTelemetryUsage,
	subscriptionAttemptUnitCostUsd,
} from "../../services/lane-telemetry";

function refusedRouteName(
	executor: string,
	settings?: { model: string } & Parameters<typeof runnerChoiceEffort>[0],
) {
	return [executor, settings?.model, settings && runnerChoiceEffort(settings)]
		.filter(Boolean)
		.join(" / ")
		.slice(0, 200);
}

/**
 * The token use of one model across every route that ran it, for pricing a
 * route with no results of its own. Rows at the same effort win when any
 * exist. Bedrock and Vertex ids match their vendor model name.
 */
function sameModelTokens(
	outcomes: RoutingOutcomeSummary[],
	model: string,
	effort: string | null,
) {
	const name = vendorModelName(model);
	const rows = outcomes.filter(
		(row) =>
			row.model &&
			row.attempts > 0 &&
			(row.tokensIn > 0 || row.tokensOut > 0) &&
			vendorModelName(row.model) === name,
	);
	const sameEffort = rows.filter((row) => (row.effort ?? null) === effort);
	const pool = sameEffort.length ? sameEffort : rows;
	if (!pool.length) return undefined;
	return {
		model,
		tokensIn: pool.reduce((sum, row) => sum + row.tokensIn, 0),
		tokensOut: pool.reduce((sum, row) => sum + row.tokensOut, 0),
		attempts: pool.reduce((sum, row) => sum + row.attempts, 0),
	};
}

export async function normalizeToolCandidates({
	tools,
	allowancePacing,
	askingJev,
	workTier,
	requiredCapabilities,
	lanePolicy,
	laneDropped,
	refused,
	providers,
	attemptPricing,
	creditPools,
	ladder,
	surplusPercent,
	outcomes,
	now,
	priceUsage,
}: Pick<ChooseWorkToolInput, "tools" | "allowancePacing"> & {
	askingJev: boolean;
	workTier: RoutingTier;
	requiredCapabilities: RunnerCapability[] | null;
	lanePolicy: LaneExecutionPolicy | null;
	laneDropped: NonNullable<RoutingDecisionDetail["laneDropped"]>;
	refused: RouteReason["refused"];
	providers: RunnerProviders;
	attemptPricing: Record<string, AttemptPricing> | undefined;
	creditPools: ReadonlyMap<string, CreditPoolReading>;
	ladder: RoutingProfile["escalationLadder"];
	/** Allowance forecast to be left at reset before it counts as unused. */
	surplusPercent: number;
	outcomes: RoutingOutcomeSummary[];
	now: number;
	priceUsage: (
		usage: Omit<
			Parameters<typeof priceLaneTelemetryUsage>[1],
			"organizationId"
		>,
	) => Promise<{ costUsd: number | null } | null> | null;
}) {
	const until = new Date(now).toISOString();
	const choices = new Map(
		await Promise.all(
			tools.flatMap((tool) =>
				(tool.menu ?? [undefined]).flatMap((settings, index) => {
					const missing = requiredCapabilities?.find(
						(need) =>
							!tool.capabilities?.includes(need) &&
							!settings?.capabilities?.includes(need),
					);
					if (missing || !requiredCapabilities) {
						refused.push({
							route: refusedRouteName(tool.executor, settings),
							why: missing
								? `This route lacks the required capability ${missing}.`
								: "The Work Item lists invalid required capabilities.",
						});
						return [];
					}
					const capacity = tool.load?.providerCapacity?.[index];
					const reservedForHard =
						!askingJev &&
						settings?.difficulty === "hard" &&
						workTier !== "hard";
					// General Work may use the route while its subscription would
					// otherwise reset with allowance unused.
					if (
						reservedForHard &&
						!(
							allowancePacing &&
							workTier === "general" &&
							capacity?.allowance &&
							routeProvider(providers, {
								tool: tool.executor,
								model: settings.model,
							})?.provider.kind === "subscription" &&
							forecastSurplus(
								{ subscription: true, ...capacity.allowance },
								surplusPercent,
							)
						)
					) {
						refused.push({
							route: refusedRouteName(tool.executor, settings),
							why: `This route is reserved for hard Work. This Work is ${workTier}.`,
						});
						return [];
					}
					// Admission refuses an unpriced lane executor, so never offer its route.
					if (lanePolicy && laneRouteUnpriced(lanePolicy, tool.executor)) {
						laneDropped.push({
							executor: tool.executor,
							model: settings?.model ?? null,
							reason: `lane executor ${tool.executor} has no price; admission refuses it`,
						});
						refused.push({
							route: refusedRouteName(tool.executor, settings),
							why: "its lane executor has no price, so admission refuses it",
						});
						return [];
					}
					// A disabled provider or hidden model is never offered.
					if (
						!routeOffered(providers, {
							tool: tool.executor,
							model: settings?.model ?? null,
							effort: settings ? runnerChoiceEffort(settings) : null,
						})
					) {
						refused.push({
							route: refusedRouteName(tool.executor, settings),
							why: "its provider, model or effort is turned off for this organization",
						});
						return [];
					}
					if (
						capacity?.backoffUntil &&
						Date.parse(capacity.backoffUntil) > now
					) {
						refused.push({
							route: refusedRouteName(tool.executor, settings),
							why: "its provider is backing off after a refusal",
						});
						return [];
					}
					const provider =
						capacity?.provider ??
						(tool.executor === "t3" && settings
							? settings.model.split("/", 1)[0]
							: undefined);
					// A route keeps its key when the runner filters or reorders the menu.
					const key = settings
						? sha256Hex(
								JSON.stringify([
									settings.model,
									runnerChoiceEffort(settings) ?? null,
								]),
							).then((hash) => `${tool.executor}.${hash}`)
						: Promise.resolve(tool.executor);
					return [
						key.then(
							(id) =>
								[
									id,
									{ tool, settings, provider, capacity, reservedForHard },
								] as const,
						),
					];
				}),
			),
		),
	);
	const outcomesByTool = new Map<string, number>();
	for (const row of outcomes) {
		if (!row.tool) continue;
		outcomesByTool.set(
			row.tool,
			(outcomesByTool.get(row.tool) ?? 0) + row.attempts,
		);
	}
	const choiceEntries = await Promise.all(
		Array.from(choices, async ([key, route]) => {
			const { tool, settings, provider, capacity, reservedForHard } = route;
			// Pricing is configured per t3 provider instance, so
			// "opencode/azure" prices as "opencode".
			const inferredProvider =
				provider?.split("/", 1)[0] ??
				(tool.executor === "tedi" || tool.executor === "t3"
					? undefined
					: tool.executor);
			const choiceModel = settings?.model ?? null;
			const creditId = routeCreditPoolId(providers, {
				tool: tool.executor,
				model: choiceModel,
				provider,
			});
			const creditProvider = creditId ? providers[creditId] : undefined;
			const creditPool =
				creditId && creditProvider?.creditPool
					? (creditPools.get(creditId) ??
						creditPoolReading(
							creditId,
							creditProvider.name,
							creditProvider.creditPool,
							now,
							null,
						))
					: undefined;
			const bareChoiceModel =
				tool.executor === "t3" && choiceModel?.includes("/")
					? choiceModel.slice(choiceModel.indexOf("/") + 1)
					: choiceModel;
			const orgPricing = resolveAttemptPricing(
				{ attemptPricing },
				tool.executor,
				inferredProvider,
				bareChoiceModel,
			);
			const subscription =
				routeProvider(providers, { tool: tool.executor, model: choiceModel })
					?.provider.kind === "subscription";
			const hardStart =
				ladder?.hardStart &&
				routeRefMatches(ladder.hardStart, {
					tool: tool.executor,
					model: choiceModel,
					effort: settings ? (runnerChoiceEffort(settings) ?? null) : null,
				});
			const windowMinutes =
				orgPricing?.basis === "subscription_share"
					? (orgPricing.windowMinutes ?? (hardStart ? 10_080 : undefined))
					: subscription || hardStart
						? 10_080
						: undefined;
			// Direct providers can report failures without a quota. Keep the
			// runner's allowance and reset together for direct routes.
			const direct = tool.executor !== "t3" ? tool.load : undefined;
			const reading = hardStart
				? capacity
				: direct?.resetsAt && direct.allowanceLeftPercent !== null
					? direct
					: capacity;
			const pace =
				windowMinutes &&
				reading?.resetsAt &&
				reading.allowanceLeftPercent !== null
					? {
							allowanceLeftPercent: reading.allowanceLeftPercent,
							resetsAt: reading.resetsAt,
							windowMinutes,
						}
					: undefined;
			let unitCost: number | null | undefined = settings?.unitCost;
			if (unitCost === undefined) {
				if (orgPricing?.basis === "subscription_share") {
					unitCost = subscriptionAttemptUnitCostUsd(orgPricing, {
						recentAttempts14d: tool.load?.recent?.total ?? null,
						outcomes30d: outcomesByTool.get(tool.executor) ?? null,
					});
				} else if (inferredProvider) {
					const choiceEffort = settings
						? (runnerChoiceEffort(settings) ?? null)
						: null;
					const matchingTokens = outcomes.find(
						(row) =>
							row.tool === tool.executor &&
							(choiceModel === null ||
								row.model === choiceModel ||
								row.model === bareChoiceModel) &&
							(choiceModel === null || (row.effort ?? null) === choiceEffort) &&
							row.pricedAttempts === 0 &&
							row.attempts > 0 &&
							(row.tokensIn > 0 || row.tokensOut > 0) &&
							Boolean(row.model),
					);
					// A route with no results of its own (Bedrock Opus) is priced at its
					// own provider's rates for the tokens the same model used on other
					// routes (Claude plan Opus).
					const sample = matchingTokens?.model
						? { ...matchingTokens, model: matchingTokens.model }
						: bareChoiceModel
							? sameModelTokens(outcomes, bareChoiceModel, choiceEffort)
							: undefined;
					if (sample) {
						const pricing = priceUsage({
							telemetry: {
								model: sample.model,
								provider: inferredProvider,
								usage: {
									input: Math.round(sample.tokensIn / sample.attempts),
									cached: 0,
									output: Math.round(sample.tokensOut / sample.attempts),
									reasoning: 0,
								},
							},
							executors: [tool.executor],
							occurredAt: until,
							costBasisHint: "metered_rate",
						});
						const priced = pricing && (await pricing);
						if (priced && priced.costUsd !== null) unitCost = priced.costUsd;
					}
				}
			}
			const reported = capacity?.allowance;
			const allowance: ChoiceAllowance | undefined = allowancePacing
				? reported && reported.state.startsWith("credits_") !== subscription
					? {
							subscription,
							plan: provider ?? tool.executor,
							state: reported.state,
							summary: reported.summary,
							windows: reported.windows,
							planPicks: capacity?.planPicks,
							...(reported.credits && {
								credits: {
									balanceUsd: reported.credits.balanceUsd,
									dailySpendUsd: reported.credits.dailySpendUsd,
								},
							}),
						}
					: {
							subscription,
							plan: provider ?? tool.executor,
							state: subscription ? "missing" : null,
							summary: subscription
								? "No allowance reading, so it does not count as spare allowance"
								: null,
							windows: [],
						}
				: undefined;
			return {
				key,
				tool: tool.executor,
				model: choiceModel,
				effort: settings ? (runnerChoiceEffort(settings) ?? null) : null,
				provider: provider ?? null,
				creditPool,
				pace,
				...(tool.load && { runnerLoad: tool.load.running + tool.load.waiting }),
				...(allowance ? { allowance } : {}),
				...(reservedForHard && { reservedForHard }),
				...(unitCost !== undefined ? { unitCost } : {}),
				...(orgPricing?.basis === "subscription_share" || subscription
					? { costBasis: "subscription_share" as const }
					: orgPricing?.basis === "metered_rate"
						? { costBasis: "metered_rate" as const }
						: {}),
			};
		}),
	);
	return { choices, choiceEntries };
}
