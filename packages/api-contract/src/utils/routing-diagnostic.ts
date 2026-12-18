import type {
	RoutingDecisionDetail,
	RoutingDecisionDiagnostic,
} from "../schemas/routing-mode";
import {
	runnerChoiceEffort,
	type RoutingPolicy,
} from "../schemas/runner-routing";
import { routeLabel } from "./routing-allowance";
import { ADAPTIVE_SUCCESS_MARGIN } from "./routing-mode";

type Choice = NonNullable<RoutingDecisionDetail["scoring"]>["choices"][number];
type Rule = Pick<RoutingPolicy["rules"][number], "name" | "routes">;

export interface PolicyRevisionRow {
	revision: number;
	updatedAt: string;
	rules: readonly Rule[];
}

/** The revision saved most recently at or before `at`; undefined before the first one. */
export function policyRevisionAt(
	revisions: readonly PolicyRevisionRow[],
	at: string,
) {
	const time = Date.parse(at);
	let best: PolicyRevisionRow | undefined;
	for (const row of revisions)
		if (
			Date.parse(row.updatedAt) <= time &&
			(!best || row.revision > best.revision)
		)
			best = row;
	return best;
}

const routeId = (tool: string, model: string | null, effort: string | null) =>
	JSON.stringify([tool, model, effort]);

/**
 * Each offered route's 1-based position in the first rule that lists every
 * offered route. The runner may offer them in another order (it groups them
 * by tier), so the offered order is not checked. A rule listing a route twice
 * (two tiers of one model) counts its first copy.
 */
function policyPositions(rules: readonly Rule[], choices: readonly Choice[]) {
	for (const rule of rules) {
		const positions = new Map<string, number>();
		rule.routes.forEach((route, index) => {
			const id = routeId(
				route.executor,
				route.model ?? null,
				runnerChoiceEffort(route) ?? null,
			);
			if (!positions.has(id)) positions.set(id, index + 1);
		});
		const found = choices.map((choice) =>
			positions.get(routeId(choice.tool, choice.model, choice.effort)),
		);
		if (choices.length && found.every((position) => position !== undefined))
			return { rule: rule.name, positions: found as number[] };
	}
	return null;
}

const UNKNOWN_ALLOWANCE = new Set(["stale", "missing", "unreported"]);
const UNKNOWN_BALANCE = new Set([
	"missing balance",
	"stale balance",
	"future balance",
]);

function balanceOf(choice: Choice, at: number) {
	const pool = choice.creditPool;
	// Without a pool reading, the runner's own credit forecast is the evidence.
	const reported = choice.allowance?.state;
	if (!pool)
		return {
			freshness: reported?.startsWith("credits_")
				? ("fresh" as const)
				: ("unknown" as const),
			note: reported?.startsWith("credits_")
				? reported.replaceAll("_", " ")
				: "not reported",
			asOf: null,
			ageMinutes: null,
			remainingUsd: null,
		};
	const asOf = pool.asOf;
	return {
		freshness:
			!asOf || UNKNOWN_BALANCE.has(pool.constraint)
				? ("unknown" as const)
				: ("fresh" as const),
		note: pool.constraint,
		asOf,
		ageMinutes: asOf ? Math.round((at - Date.parse(asOf)) / 60_000) : null,
		remainingUsd: pool.remainingUsd,
	};
}

function basisOf(
	reason: string | null,
	scoring: RoutingDecisionDetail["scoring"],
) {
	if (!scoring) return "none" as const;
	const summary = `${scoring.summary} ${reason ?? ""}`;
	if (summary.includes("Allowance pacing chose")) return "allowance_pacing";
	if (summary.includes("Configured route order selected"))
		return "configured_order";
	return "scored";
}

/**
 * Join one recorded decision to the runner policy revision in effect and
 * explain it: where each offered route stood in the runner's menu (the order
 * the runner offered it, kept by the decision), where it stood in the
 * policy's rule, its rank by expected success with and without the routing
 * calibration's offset, and whether the balance or allowance it was weighed
 * on was fresh. Menu position is never inferred from scores, and a stale or
 * unreported balance is `unknown`.
 */
export function explainRoutingDecision(input: {
	at: string;
	reason: string | null;
	detail: Pick<RoutingDecisionDetail, "chosenKey" | "scoring"> | null;
	revision: PolicyRevisionRow | undefined;
}): RoutingDecisionDiagnostic {
	const scoring = input.detail?.scoring ?? null;
	const choices = scoring?.choices ?? [];
	const at = Date.parse(input.at);
	const policy = input.revision
		? policyPositions(input.revision.rules, choices)
		: null;
	const rank = (score: (choice: Choice) => number | undefined) => {
		const order = choices
			.map((choice, index) => ({ index, value: score(choice) ?? -1 }))
			.sort((a, b) => b.value - a.value || a.index - b.index);
		return new Map(order.map(({ index }, position) => [index, position + 1]));
	};
	const scoreRank = rank((choice) => choice.expectedSuccess);
	const uncalibratedRank = rank(
		(choice) => choice.uncalibratedSuccess ?? choice.expectedSuccess,
	);
	const floor =
		Math.max(
			...choices.map((choice) =>
				choice.eligible === false ? -1 : (choice.expectedSuccess ?? -1),
			),
		) - ADAPTIVE_SUCCESS_MARGIN;
	const routes = choices.map((choice, index) => {
		const subscription = choice.costBasis === "subscription_share";
		const state = choice.allowance?.state ?? null;
		return {
			key: choice.key,
			route: routeLabel(choice),
			menuPosition: index + 1,
			policyPosition: policy?.positions[index] ?? null,
			scoreRank: scoreRank.get(index)!,
			eligible: choice.eligible ?? null,
			comparable:
				choice.eligible !== false && (choice.expectedSuccess ?? -1) >= floor,
			expectedSuccess: choice.expectedSuccess ?? null,
			calibrationOffset: choice.calibrationOffset ?? null,
			uncalibratedRank: uncalibratedRank.get(index)!,
			expectedCostPerLandedUsd: choice.expectedCostPerLandedUsd ?? null,
			costBasis: choice.costBasis ?? null,
			allowance:
				subscription && state
					? {
							state,
							freshness: UNKNOWN_ALLOWANCE.has(state)
								? ("unknown" as const)
								: ("fresh" as const),
						}
					: null,
			balance: subscription ? null : balanceOf(choice, at),
		};
	});
	const eligible = routes.filter((route) => route.eligible !== false);
	const chosen = routes.find(
		(route) => route.key === (input.detail?.chosenKey ?? scoring?.chosen),
	);
	return {
		policyRevision: input.revision
			? {
					revision: input.revision.revision,
					savedAt: new Date(input.revision.updatedAt).toISOString(),
				}
			: null,
		rule: policy?.rule ?? null,
		basis: basisOf(input.reason, scoring),
		routes,
		eligibleKeys: eligible.map((route) => route.key),
		chosen: chosen
			? {
					key: chosen.key,
					menuPosition: chosen.menuPosition,
					policyPosition: chosen.policyPosition,
					scoreRank: chosen.scoreRank,
					firstEligibleInMenu: eligible[0]?.key === chosen.key,
					firstEligibleInPolicy:
						chosen.policyPosition === null
							? null
							: eligible.every(
									(route) =>
										route.policyPosition !== null &&
										route.policyPosition >= chosen.policyPosition!,
								),
					bestScore: chosen.scoreRank === 1,
					bestBeforeCalibration: chosen.uncalibratedRank === 1,
					reason: input.reason,
				}
			: null,
	};
}
