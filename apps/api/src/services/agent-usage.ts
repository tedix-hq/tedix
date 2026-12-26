/** The Usage page's report: runs, costs, credits and plan limits for one period. */

import type {
	AgentUsagePeriod,
	AgentUsageUnpricedCursorSchema,
} from "@tedix/api-contract/schemas/billing-agent-usage";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { listCreditUsageBuckets } from "@tedix/db/queries/billing/dashboard";
import { getCreditPoolSnapshot } from "@tedix/db/queries/billing/credit-pool";
import {
	getOrgCallCostProvenanceGroups,
	getOrgVertexImageUsage,
} from "@tedix/db/queries/tedi-usage-reports";
import { summarizeWorkAttemptOutcomes } from "@tedix/db/queries/work-items/attempt-outcomes";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { readRunnerUsage } from "@tedix/db/queries/work-items/runner-usage";
import { listWorkOverEstimate } from "@tedix/db/queries/work-items/work-cost-variance";
import type * as z from "zod";
import {
	limitDbReads,
	summarizeModelOutcomes,
} from "../lib/agent-usage-outcomes";
import { summarizeAgentUsage } from "../lib/agent-usage-summary";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";
import { latestPlanReadings } from "../lib/plan-limits";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "../rpc/context";
import {
	readOrganizationAttemptPricing,
	readOrganizationProviders,
} from "./organization-runner-pricing";
import { readProviderCreditUsage } from "./provider-credit-usage";

const DAY_MS = 86_400_000;

const agentUsageDays = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 };

/**
 * A request's Postgres scope opens at most three connections, and a query
 * that waits 10 s for one fails ("Postgres pool wait timed out", 18 Dec
 * 2026). The report's reads take turns here instead of queueing in the pool.
 */
const SHARED_DB_READS = 3;
/** Cloudflare, Bedrock and credit-pool readings are dropped after this. */
const SIDE_READ_BUDGET_MS = 6_000;

/** Callers check billing access first: the report holds billing figures. */
export async function readAgentUsage(
	context: BaseContext,
	orgId: string,
	input: {
		period: AgentUsagePeriod;
		unpricedCursor?: z.infer<typeof AgentUsageUnpricedCursorSchema>;
	},
) {
	const now = Date.now();
	const reportEnd = input.unpricedCursor
		? Math.min(now, Date.parse(input.unpricedCursor.to))
		: now;
	const to = new Date(reportEnd).toISOString();
	const from = new Date(
		reportEnd - agentUsageDays[input.period] * DAY_MS,
	).toISOString();
	const hourly = input.period === "24h";
	const managed = resolveBillingSettlementMode(context.env) === "managed";
	const platformUsage =
		managed && context.authType !== "tedi" && isPlatformPrincipal(context);
	const shared = limitDbReads(SHARED_DB_READS);
	/** When each part was ready, in ms after the request began. */
	const readyMs: Record<string, number> = {};
	const timed = async <T>(part: string, read: Promise<T>): Promise<T> => {
		try {
			return await read;
		} finally {
			readyMs[`${part}Ms`] = Date.now() - now;
		}
	};
	const sideReadsBy = now + SIDE_READ_BUDGET_MS;
	const cut: string[] = [];
	const sideRead = async <T, F>(
		part: string,
		read: Promise<T>,
		fallback: F,
	): Promise<T | F> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				timed(part, read),
				new Promise<F>((resolve) => {
					timer = setTimeout(() => {
						cut.push(part);
						resolve(fallback);
					}, sideReadsBy - Date.now());
				}),
			]);
		} catch (error) {
			console.warn(
				`Agent usage ${part} unavailable`,
				safeExceptionTopology(error),
			);
			return fallback;
		} finally {
			clearTimeout(timer);
		}
	};
	// Started first, slowest first, so they take the shared slots ahead of the
	// side reads.
	const required = Promise.all([
		timed(
			"runner",
			readRunnerUsage(context.db, {
				orgId,
				from,
				to,
				hourly,
				attemptPricing: shared(() =>
					readOrganizationAttemptPricing(context, orgId),
				),
				unpricedBefore: input.unpricedCursor,
				limit: shared,
			}),
		),
		timed(
			"planReports",
			shared(() => listDispatcherHealthReports(context.db, orgId)),
		),
		timed(
			"overEstimate",
			shared(async () => listWorkOverEstimate(context.db, { orgId, from, to })),
		),
		managed
			? timed(
					"credits",
					shared(() =>
						listCreditUsageBuckets(context.db, {
							organizationId: orgId,
							from,
							to,
							hourly,
						}),
					),
				)
			: [],
		managed
			? timed(
					"creditPool",
					shared(() =>
						getCreditPoolSnapshot(context.db, {
							organizationId: orgId,
							now: to,
						}),
					),
				)
			: null,
		timed(
			"outcomes",
			shared(() =>
				summarizeWorkAttemptOutcomes(context.db, {
					orgId,
					since: from,
					until: to,
					limit: 1000,
					includeProjectCosts: true,
				}),
			),
		),
		timed(
			"vertexImages",
			shared(() => getOrgVertexImageUsage(context.db, orgId, { from, to })),
		),
	]);
	const [
		[runner, reports, overEstimate, credits, pool, outcomes, vertexImages],
		cloudflare,
		bedrockGroups,
		providerCreditPools,
	] = await Promise.all([
		required,
		sideRead(
			"cloudflare",
			platformUsage
				? import("../lib/cloudflare-usage-report").then(
						({ readCloudflareUsageReport }) =>
							readCloudflareUsageReport(context.env, { from, to }, shared),
					)
				: Promise.resolve(undefined),
			undefined,
		),
		sideRead(
			"bedrock",
			shared(() =>
				getOrgCallCostProvenanceGroups(context.db, orgId, from, {
					to,
					provider: "aws-bedrock",
				}),
			),
			[],
		),
		sideRead(
			"providerCreditPools",
			shared(async () =>
				readProviderCreditUsage(
					context,
					orgId,
					await readOrganizationProviders(context, orgId),
					now,
				),
			),
			undefined,
		),
	]);
	if (cut.length > 0)
		console.warn("Agent usage side reads cut", { parts: cut });
	// Timings only: no figure from the report may reach the logs.
	const timings = { cut, wallMs: Date.now() - now, ...readyMs };
	console.info({ event: "agent_usage_read", period: input.period, ...timings });
	const bedrock = {
		calls: 0,
		tokens: 0,
		estimatedCostUsd: null as number | null,
		unpricedCalls: 0,
	};
	for (const group of bedrockGroups) {
		bedrock.calls += group.rowCount;
		bedrock.tokens += group.totalTokens;
		if (
			group.dataQuality === "ok" &&
			group.costBasis === "governed_estimate" &&
			group.hasCost
		)
			bedrock.estimatedCostUsd =
				(bedrock.estimatedCostUsd ?? 0) + group.costUsd;
		else bedrock.unpricedCalls += group.rowCount;
	}
	const projectCosts = new Map(
		outcomes.projectCosts?.map((row) => [
			row.projectId,
			row.costPerCompletedItemUsd,
		]),
	);
	const usage = {
		from,
		to,
		...runner,
		summary: summarizeAgentUsage({
			from,
			to,
			hourly,
			groups: runner.groups,
			credits,
			creditFx: pool?.creditFx ?? null,
		}),
		projects: runner.projects.map((project) => ({
			...project,
			costPerCompletedItemUsd: projectCosts.get(project.projectId) ?? null,
		})),
		credits,
		overEstimate,
		modelOutcomes: summarizeModelOutcomes(outcomes.rows),
		creditFx: pool?.creditFx ?? null,
		vertexImages,
		bedrock: bedrock.calls > 0 ? bedrock : undefined,
		cloudflare,
		limits: latestPlanReadings(reports, pool, now),
		providerCreditPools,
	};
	return { usage, timings };
}
