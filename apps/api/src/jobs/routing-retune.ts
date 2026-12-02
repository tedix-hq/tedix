import {
	organizationRunnerPolicySchema,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	pickByRoutingMode,
	resolveRoutingMode,
	ROUTING_MIN_ATTEMPTS,
	type RoutingCandidate,
} from "@tedix/api-contract/utils/routing-mode";
import type { DbQueryClient } from "@tedix/db/query-client";
import { isD1CoreStore } from "@tedix/db/core-store/scope";
import {
	appendRunnerPolicyRevision,
	listRunnerPolicyOrgs,
	listRunnerPolicyRevisions,
} from "@tedix/db/queries/runner-policy";
import { readRoutingModeScopes } from "@tedix/db/queries/routing-mode";
import {
	summarizeWorkAttemptOutcomes,
	type WorkAttemptOutcomeSummaryRow,
} from "@tedix/db/queries/work-items/attempt-outcomes";
import type { WorkAttemptOutcomeRow } from "@tedix/db/schema/work-items";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

/**
 * Nightly routing retune. For every organization with a runner policy, the job
 * weighs the last 30 days of recorded Work Attempt outcomes and rewrites the
 * policy it governs: rule route priors follow the routing mode's measured
 * pick, tools with a measured losing record leave Clef's menu, runner menus
 * shed measured losers, the exploration share rises when evidence is thin and
 * falls when a leader is clear, and the near-limit threshold follows how
 * low-headroom attempts actually fared. Every applied revision carries its
 * reasons; a retune chain that measurably hurt the success rate is rolled
 * back to the revision before it.
 *
 * The measured outcome stamps (`metadata.routing.policyRevision` and
 * `headroom`) appear only on attempts dispatched after the dispatcher stamps
 * them; until then rollback and near-limit evaluation see no rows and stay
 * inert.
 */

const JOB_ACTOR = "routing-retune";
const DAY_MS = 86_400_000;
const TUNE_DAYS = 30;
/** A menu entry needs this much history before its record can remove it. */
const MENU_MIN_ATTEMPTS = 10;
/** Below this success rate a measured tool leaves the Clef and runner menus. */
const MENU_SUCCESS_FLOOR = 0.1;
/** Never leave Clef fewer than this many tools. */
const MENU_MIN_TOOLS = 2;
const EXPLORATION_MIN = 0.05;
const EXPLORATION_MAX = 0.5;
const EXPLORATION_STEP = 0.05;
/** A clear leader suppresses exploration when it leads by this much. */
const EXPLORATION_LEAD = 0.1;
/** Total measured attempts needed before a leader counts as established. */
const EXPLORATION_MIN_ATTEMPTS = 20;
const NEAR_LIMIT_MIN = 5;
const NEAR_LIMIT_MAX = 50;
const NEAR_LIMIT_STEP = 5;
/** Low-headroom attempts needed before they move the near-limit threshold. */
const HEADROOM_MIN_ATTEMPTS = 5;
/** Rollback needs this much evidence both under and before the retune chain. */
const ROLLBACK_MIN_ATTEMPTS = 8;
const ROLLBACK_SUCCESS_DROP = 0.1;
/** Policy revisions fetched per organization to find the retune chain's base. */
const REVISION_LOOKBACK = 12;
const ROLLBACK_REASON_PREFIX = "Rolled back";

export interface RetuneChange {
	field: string;
	reason: string;
}

function summarizeRetuneOutcomes(
	db: DbQueryClient,
	params: Parameters<typeof summarizeWorkAttemptOutcomes>[1],
) {
	return summarizeWorkAttemptOutcomes(db, {
		...params,
		excludeInfrastructure: true,
	});
}

interface ToolTally {
	attempts: number;
	succeeded: number;
	/** Committed or estimated spend over priced succeeded Attempts. */
	costMicros: number;
	/** Succeeded Attempts whose spend is fully reported. */
	priced: number;
	/** Wall time over succeeded Attempts. */
	wallMs: number;
}

export interface ToolStats {
	attempts: number;
	succeeded: number;
	successRate: number;
	costPerSuccessUsd: number | null;
	timePerSuccessMs: number | null;
}

const tallyFrom = (row: WorkAttemptOutcomeSummaryRow): ToolTally => ({
	attempts: row.attempts,
	succeeded: row.succeeded,
	costMicros:
		row.costPerSuccessMicros === null
			? 0
			: row.costPerSuccessMicros * row.succeeded,
	priced: row.costPerSuccessMicros === null ? 0 : row.succeeded,
	wallMs: (row.timePerSuccessMs ?? 0) * row.succeeded,
});

function mergeTally(a: ToolTally, b: ToolTally): ToolTally {
	return {
		attempts: a.attempts + b.attempts,
		succeeded: a.succeeded + b.succeeded,
		costMicros: a.costMicros + b.costMicros,
		priced: a.priced + b.priced,
		wallMs: a.wallMs + b.wallMs,
	};
}

function statsOf(tally: ToolTally): ToolStats {
	return {
		attempts: tally.attempts,
		succeeded: tally.succeeded,
		successRate: tally.attempts ? tally.succeeded / tally.attempts : 0,
		costPerSuccessUsd:
			tally.succeeded > 0 && tally.priced === tally.succeeded
				? tally.costMicros / tally.succeeded / 1_000_000
				: null,
		timePerSuccessMs:
			tally.succeeded > 0 ? tally.wallMs / tally.succeeded : null,
	};
}

function tallyByTool(rows: readonly WorkAttemptOutcomeSummaryRow[]) {
	const perTool = new Map<string, ToolTally>();
	for (const row of rows) {
		if (!row.tool) continue;
		const tally = tallyFrom(row);
		const prior = perTool.get(row.tool);
		perTool.set(row.tool, prior ? mergeTally(prior, tally) : tally);
	}
	return perTool;
}

const percent = (rate: number) => `${Math.round(rate * 100)}%`;

/**
 * The measured choice the routing mode makes for a rule's routes. Only tools
 * meeting {@link ROUTING_MIN_ATTEMPTS} influence the pick; an unmeasured route
 * keeps its place.
 */
export function retuneRuleRoutes(
	ruleName: string,
	routes: readonly { executor: string }[],
	perTool: ReadonlyMap<string, ToolStats>,
	resolved: Parameters<typeof pickByRoutingMode>[1],
	changes: RetuneChange[],
) {
	if (routes.length < 2) return [...routes];
	const candidates: RoutingCandidate[] = routes.map((route) => {
		const stats = perTool.get(route.executor);
		return {
			key: route.executor,
			attempts: stats?.attempts ?? 0,
			successRate: stats?.attempts ? stats.successRate : null,
			costPerSuccessUsd: stats?.costPerSuccessUsd ?? null,
		};
	});
	const pick = pickByRoutingMode(candidates, resolved);
	if (!pick || routes[0]!.executor === pick.key) return [...routes];
	const winner = routes.findIndex((route) => route.executor === pick.key);
	if (winner < 0) return [...routes];
	changes.push({
		field: `rules.${ruleName}`,
		reason: `moved ${pick.key} ahead of ${routes[0]!.executor}: ${pick.reason}`,
	});
	return [routes[winner]!, ...routes.filter((_, index) => index !== winner)];
}

/**
 * Remove measured losers while retaining protected entries and at least `keep`.
 */
export function pruneMenu(
	entries: readonly string[],
	perTool: ReadonlyMap<string, ToolStats>,
	keep: number,
	changes: RetuneChange[],
	field: string,
	protectedEntries?: ReadonlySet<string>,
) {
	const remaining = [...entries];
	const losers = entries
		.map((entry) => ({ entry, stats: perTool.get(entry) }))
		.filter(
			({ entry, stats }) =>
				!protectedEntries?.has(entry) &&
				stats !== undefined &&
				stats.attempts >= MENU_MIN_ATTEMPTS &&
				stats.successRate < MENU_SUCCESS_FLOOR,
		)
		.sort((a, b) => a.stats!.successRate - b.stats!.successRate);
	for (const { entry, stats } of losers) {
		if (remaining.length <= keep) break;
		remaining.splice(remaining.indexOf(entry), 1);
		changes.push({
			field,
			reason: `removed ${entry}: ${percent(stats!.successRate)} success over ${stats!.attempts} attempts in ${TUNE_DAYS} days`,
		});
	}
	return remaining;
}

/** The exploration share that fits the evidence, or the current one. */
export function retuneExplorationShare(
	current: number,
	perTool: ReadonlyMap<string, ToolStats>,
	changes: RetuneChange[],
) {
	const measured = [...perTool.values()].filter(
		(stats) => stats.attempts >= ROUTING_MIN_ATTEMPTS,
	);
	const total = measured.reduce((sum, stats) => sum + stats.attempts, 0);
	const [best, runnerUp] = [...measured].sort(
		(a, b) => b.successRate - a.successRate,
	);
	if (measured.length < 2 || total < EXPLORATION_MIN_ATTEMPTS) {
		const next = Math.min(EXPLORATION_MAX, current + EXPLORATION_STEP);
		if (next === current) return current;
		changes.push({
			field: "explorationShare",
			reason: `raised to ${next}: thin evidence (${total} measured attempts) needs broader coverage`,
		});
		return next;
	}
	if (best!.successRate - (runnerUp?.successRate ?? 0) >= EXPLORATION_LEAD) {
		const next = Math.max(EXPLORATION_MIN, current - EXPLORATION_STEP);
		if (next === current) return current;
		changes.push({
			field: "explorationShare",
			reason: `lowered to ${next}: a leader is established (${percent(best!.successRate)} vs ${percent(runnerUp!.successRate)})`,
		});
		return next;
	}
	return current;
}

/** The near-limit threshold that fits how low-headroom attempts fared. */
export function retuneNearLimit(
	current: number,
	below: { attempts: number; successRate: number },
	above: { attempts: number; successRate: number } | null,
	changes: RetuneChange[],
) {
	if (below.attempts < HEADROOM_MIN_ATTEMPTS) return current;
	const aboveRate = above && above.attempts > 0 ? above.successRate : null;
	if (aboveRate !== null && below.successRate < aboveRate - 0.1) {
		const next = Math.min(NEAR_LIMIT_MAX, current + NEAR_LIMIT_STEP);
		if (next === current) return current;
		changes.push({
			field: "nearLimitPercent",
			reason: `raised to ${next}: attempts starting under ${current}% headroom succeeded at ${percent(below.successRate)} vs ${percent(aboveRate)} above it`,
		});
		return next;
	}
	if (aboveRate !== null && below.successRate >= aboveRate) {
		const next = Math.max(NEAR_LIMIT_MIN, current - NEAR_LIMIT_STEP);
		if (next === current) return current;
		changes.push({
			field: "nearLimitPercent",
			reason: `lowered to ${next}: attempts starting under ${current}% headroom succeed as well as those above it`,
		});
		return next;
	}
	return current;
}

type RevisionRow = {
	revision: number;
	updatedAt: string;
	updatedBy: string;
	reason: string | null;
	policy: OrganizationRunnerPolicy;
};

/**
 * Roll back a live chain of retune-made revisions when the attempts run under
 * it measurably hurt the success rate versus the revision before the chain.
 * The restored revision is a fresh append, not a rewrite of history.
 */
async function rollbackIfRegressed(
	db: DbQueryClient,
	organizationId: string,
	revisions: RevisionRow[],
	nowIso: string,
): Promise<"rolled_back" | "clean" | "conflict"> {
	const current = revisions[0]!;
	if (
		current.updatedBy !== JOB_ACTOR ||
		current.reason?.startsWith(ROLLBACK_REASON_PREFIX)
	)
		return "clean";
	// Revisions arrive newest first; the chain is every retune-made revision
	// down to the first owner-made or rollback revision, which is the base.
	const baseIndex = revisions.findIndex(
		(revision) =>
			revision.updatedBy !== JOB_ACTOR ||
			revision.reason?.startsWith(ROLLBACK_REASON_PREFIX),
	);
	const base =
		baseIndex < 0 ? revisions[revisions.length - 1]! : revisions[baseIndex]!;
	const chain = (
		baseIndex < 0 ? revisions : revisions.slice(0, baseIndex)
	).reverse();
	let under = { attempts: 0, succeeded: 0 };
	for (const link of chain) {
		const summary = await summarizeRetuneOutcomes(db, {
			orgId: organizationId,
			policyRevision: link.revision,
			startedSince: link.updatedAt,
			limit: 1000,
		});
		for (const row of summary.rows) {
			under.attempts += row.attempts;
			under.succeeded += row.succeeded;
		}
	}
	const baseline = await summarizeRetuneOutcomes(db, {
		orgId: organizationId,
		policyRevision: base.revision,
		startedSince: base.updatedAt,
		limit: 1000,
	});
	let before = { attempts: 0, succeeded: 0 };
	for (const row of baseline.rows) {
		before.attempts += row.attempts;
		before.succeeded += row.succeeded;
	}
	if (
		under.attempts < ROLLBACK_MIN_ATTEMPTS ||
		before.attempts < ROLLBACK_MIN_ATTEMPTS
	)
		return "clean";
	const underRate = under.succeeded / under.attempts;
	const beforeRate = before.succeeded / before.attempts;
	if (underRate >= beforeRate - ROLLBACK_SUCCESS_DROP) return "clean";
	const saved = await appendRunnerPolicyRevision(db, {
		organizationId,
		expectedRevision: current.revision,
		policy: base.policy,
		updatedAt: nowIso,
		updatedBy: JOB_ACTOR,
		reason:
			`${ROLLBACK_REASON_PREFIX} revision${chain.length > 1 ? "s" : ""} ${chain.map((link) => link.revision).join(", ")}: ` +
			`success ${percent(underRate)} over ${under.attempts} attempts versus ${percent(beforeRate)} over ${before.attempts} under revision ${base.revision}`,
	});
	if (!saved) return "conflict";
	console.log(
		JSON.stringify({
			event: "routing_retune.rollback",
			organizationId,
			revision: saved.revision,
			restoredRevision: base.revision,
			underRate,
			beforeRate,
		}),
	);
	return "rolled_back";
}

/** Per-tool tallies for the (size, risk) scope a rule names, cached per pair. */
function ruleStatsQueries(
	db: DbQueryClient,
	organizationId: string,
	since: string,
	until: string,
) {
	const cache = new Map<string, Promise<Map<string, ToolTally>>>();
	const fetch = (size: string | null, risk: string | null) => {
		const key = `${size ?? ""}${risk ?? ""}`;
		let pending = cache.get(key);
		if (!pending) {
			pending = summarizeRetuneOutcomes(db, {
				orgId: organizationId,
				size: size ?? undefined,
				riskLevel: (risk ?? undefined) as
					| WorkAttemptOutcomeRow["riskLevel"]
					| undefined,
				since,
				until,
				limit: 1000,
			}).then((summary) => tallyByTool(summary.rows));
			cache.set(key, pending);
		}
		return pending;
	};
	return async (rule: { sizes: string[]; risks: string[] }) => {
		const sizes: (string | null)[] = rule.sizes.length ? rule.sizes : [null];
		const risks: (string | null)[] = rule.risks.length ? rule.risks : [null];
		const merged = new Map<string, ToolTally>();
		for (const size of sizes)
			for (const risk of risks)
				for (const [tool, tally] of await fetch(size, risk)) {
					const prior = merged.get(tool);
					merged.set(tool, prior ? mergeTally(prior, tally) : tally);
				}
		const perTool = new Map<string, ToolStats>();
		for (const [tool, tally] of merged) perTool.set(tool, statsOf(tally));
		return perTool;
	};
}

async function retuneOrganization(
	db: DbQueryClient,
	organizationId: string,
	now: Date,
): Promise<string> {
	const nowIso = now.toISOString();
	const revisions = (await listRunnerPolicyRevisions(
		db,
		organizationId,
		REVISION_LOOKBACK,
	)) as RevisionRow[];
	const current = revisions[0];
	if (!current) return "no_policy";
	const rollback = await rollbackIfRegressed(
		db,
		organizationId,
		revisions,
		nowIso,
	);
	if (rollback !== "clean") return rollback;

	const since = new Date(now.getTime() - TUNE_DAYS * DAY_MS).toISOString();
	const allRows = await summarizeRetuneOutcomes(db, {
		orgId: organizationId,
		since,
		until: nowIso,
		limit: 1000,
	});
	const perTool = new Map<string, ToolStats>();
	for (const [tool, tally] of tallyByTool(allRows.rows))
		perTool.set(tool, statsOf(tally));

	const scopes = await readRoutingModeScopes(db, { organizationId });
	const organization = scopes.find((scope) => scope.scope === "organization");
	const resolved = resolveRoutingMode({
		organization: organization
			? {
					mode: organization.mode,
					economySuccessFloor: organization.economySuccessFloor,
				}
			: undefined,
	});

	const policy = current.policy;
	const routing = policy.routing;
	const changes: RetuneChange[] = [];
	const statsFor = ruleStatsQueries(db, organizationId, since, nowIso);
	const rules = [] as typeof routing.rules;
	const protectedRunners = new Set<string>(
		routing.workModels?.map((pin) => pin.executor),
	);
	for (const rule of routing.rules) {
		if (rule.routes[0]) protectedRunners.add(rule.routes[0].executor);
		const scoped =
			rule.sizes.length || rule.risks.length ? await statsFor(rule) : perTool;
		const routes = retuneRuleRoutes(
			rule.name,
			rule.routes,
			scoped,
			resolved,
			changes,
		);
		if (routes[0]) protectedRunners.add(routes[0].executor);
		rules.push(
			routes === rule.routes ||
				routes.every((route, index) => route === rule.routes[index])
				? rule
				: { ...rule, routes: routes as typeof rule.routes },
		);
	}

	const tools = routing.tools
		? Object.fromEntries(
				Object.entries(routing.tools).map(([executor, spec]) => [
					executor,
					spec,
				]),
			)
		: undefined;
	const toolOrder = pruneMenu(
		Object.keys(tools ?? {}),
		perTool,
		MENU_MIN_TOOLS,
		changes,
		"tools",
	);
	const nextTools = tools
		? Object.fromEntries(
				toolOrder.map((executor) => [
					executor as keyof typeof tools,
					tools[executor as keyof typeof tools]!,
				]),
			)
		: undefined;

	const runners = pruneMenu(
		policy.runners.filter((runner) => runner !== "any-local"),
		perTool,
		1,
		changes,
		"runners",
		protectedRunners,
	);
	const nextRunners = policy.runners.filter(
		(runner) => runner === "any-local" || runners.includes(runner),
	);

	const explorationShare = retuneExplorationShare(
		routing.explorationShare ?? 0.15,
		perTool,
		changes,
	);

	const [below, above] = await Promise.all([
		summarizeRetuneOutcomes(db, {
			orgId: organizationId,
			headroomAtMost: routing.nearLimitPercent,
			since,
			until: nowIso,
			limit: 1000,
		}),
		summarizeRetuneOutcomes(db, {
			orgId: organizationId,
			headroomAbove: routing.nearLimitPercent,
			since,
			until: nowIso,
			limit: 1000,
		}),
	]);
	const summarizeRates = (summary: typeof below) => {
		let attempts = 0;
		let succeeded = 0;
		for (const row of summary.rows) {
			attempts += row.attempts;
			succeeded += row.succeeded;
		}
		return { attempts, successRate: attempts ? succeeded / attempts : 0 };
	};
	const nearLimitPercent = retuneNearLimit(
		routing.nearLimitPercent,
		summarizeRates(below),
		summarizeRates(above),
		changes,
	);

	const next: OrganizationRunnerPolicy = {
		runners: nextRunners,
		routing: {
			...routing,
			rules,
			tools: nextTools,
			explorationShare,
			nearLimitPercent,
		},
	};
	if (JSON.stringify(next) === JSON.stringify(policy)) return "unchanged";
	const parsed = organizationRunnerPolicySchema.safeParse(next);
	if (!parsed.success) {
		console.warn(
			JSON.stringify({
				event: "routing_retune.invalid",
				organizationId,
				issues: parsed.error.issues.map((issue) => issue.message),
			}),
		);
		return "invalid";
	}
	const reason = changes
		.map((change) => `${change.field}: ${change.reason}`)
		.join("; ")
		.slice(0, 2_000);
	const saved = await appendRunnerPolicyRevision(db, {
		organizationId,
		expectedRevision: current.revision,
		policy: parsed.data,
		updatedAt: nowIso,
		updatedBy: JOB_ACTOR,
		reason,
	});
	if (!saved) return "conflict";
	console.log(
		JSON.stringify({
			event: "routing_retune.revision",
			organizationId,
			revision: saved.revision,
			changes,
		}),
	);
	return "revised";
}

export interface RetuneCounts extends Record<string, number> {
	orgs: number;
	noPolicy: number;
	revised: number;
	rolledBack: number;
	unchanged: number;
	conflict: number;
	invalid: number;
	failed: number;
}

/** One nightly pass over every organization holding a runner policy. */
export async function retuneOrgRouting(
	db: DbQueryClient,
	env: { CORE_STORE?: string },
	now: Date,
): Promise<RetuneCounts> {
	const counts: RetuneCounts = {
		orgs: 0,
		noPolicy: 0,
		revised: 0,
		rolledBack: 0,
		unchanged: 0,
		conflict: 0,
		invalid: 0,
		failed: 0,
	};
	if (isD1CoreStore(env)) return counts;
	for (const organizationId of await listRunnerPolicyOrgs(db)) {
		counts.orgs++;
		try {
			const result = await retuneOrganization(db, organizationId, now);
			if (result === "no_policy") counts.noPolicy++;
			else if (result === "revised") counts.revised++;
			else if (result === "rolled_back") counts.rolledBack++;
			else if (result === "conflict") counts.conflict++;
			else if (result === "invalid") counts.invalid++;
			else counts.unchanged++;
		} catch (error) {
			counts.failed++;
			console.error(
				JSON.stringify({
					event: "routing_retune.org_failed",
					organizationId,
					exception: safeExceptionTopology(error),
				}),
			);
		}
	}
	return counts;
}
