import { routingDecisions } from "@tedix/api-contract/utils/routing-profile";
import { resolveRoutingProfileFor } from "../rpc/routers/routing-profile-resolver";
import {
	organizationRunnerPolicySchema,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { resolveRoutingMode } from "@tedix/api-contract/utils/routing-mode";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	appendRunnerPolicyRevision,
	listRunnerPolicyOrgs,
	listRunnerPolicyRevisions,
} from "@tedix/db/queries/runner-policy";
import { readRoutingModeScopes } from "@tedix/db/queries/routing-mode/settings";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { percent, type RetuneChange } from "./routing-retune-change";
import { MENU_MIN_TOOLS, pruneMenu } from "./routing-retune-menu";
import { retuneRuleRoutes } from "./routing-retune-routes";
import {
	ruleStatsQueries,
	summarizeRetuneOutcomes,
	toolStatsFromRows,
	TUNE_DAYS,
} from "./routing-retune-stats";

/**
 * Nightly routing retune. For every organization with a runner policy, the job
 * weighs the last 30 days of recorded Work Attempt outcomes and rewrites the
 * policy it governs: rule route priors follow the routing mode's measured
 * pick, tools with a measured losing record leave Clef's menu, runner menus
 * shed measured losers, and the near-limit threshold follows how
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
	const perTool = toolStatsFromRows(allRows.rows);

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

	const { organizationProfile } = await resolveRoutingProfileFor(
		db,
		organizationId,
		null,
		null,
	);
	const successMargin =
		routingDecisions(organizationProfile).successMarginPercent / 100;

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
			successMargin,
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

	// The retune touches only routing and runners; providers, credits, source
	// order and every other setting stay as the owner saved them.
	const next: OrganizationRunnerPolicy = {
		...policy,
		runners: nextRunners,
		routing: {
			...routing,
			rules,
			tools: nextTools,
			nearLimitPercent,
		},
	};
	if (!changes.length || JSON.stringify(next) === JSON.stringify(policy))
		return "unchanged";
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
	_env: { CORE_STORE?: string },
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
