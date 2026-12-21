/** Daily credit usage and agent usage reads. */

import {
	listCreditUsageBuckets,
	listDailyCreditUsage,
} from "@tedix/db/queries/billing/dashboard";
import { summarizeWorkAttemptOutcomes } from "@tedix/db/queries/work-items/attempt-outcomes";
import { readRunnerUsage } from "@tedix/db/queries/work-items/runner-usage";
import { listWorkOverEstimate } from "@tedix/db/queries/work-items/work-cost-variance";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health-reports";
import type { RunnerPlanUsage } from "@tedix/api-contract/schemas/runner-plan-usage";
import {
	getOrgCallCostProvenanceGroups,
	getOrgVertexImageUsage,
} from "@tedix/db/queries/tedi-usage-reports";
import { monthlyAllowanceCredits } from "@tedix/api-contract/utils/credit-pricing";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getCreditPoolSnapshot } from "@tedix/db/queries/billing/credit-pool";
import { summarizeAgentUsage } from "../../../lib/agent-usage-summary";
import { resolveBillingSettlementMode } from "../../../lib/billing-settlement-mode";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { readProviderCreditUsage } from "../../../services/provider-credit-usage";
import {
	readOrganizationAttemptPricing,
	readOrganizationProviders,
} from "../../../services/organization-runner-pricing";
import { requireOrgId } from "../../org-scope";
import { withAuthorization } from "../../orpc-authorization";
import { withFleetAuthority } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import { os, requireCreditPool, billingOrganization } from "./shared";
import { limitDbReads, summarizeModelOutcomes } from "./usage-outcomes";

const DAY_MS = 86_400_000;

export const getDailyUsageContract = os.getDailyUsage
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context, input }) => {
		const organizationId = billingOrganization(context);
		const now = new Date();
		const midnight = Date.UTC(
			now.getUTCFullYear(),
			now.getUTCMonth(),
			now.getUTCDate(),
		);
		const nowIso = now.toISOString();
		const snapshot = await requireCreditPool(context, organizationId, nowIso);
		const from =
			input.window === "month"
				? snapshot.periodStart
				: new Date(
						Math.max(
							Date.parse(snapshot.periodStart),
							midnight - (input.window === "30d" ? 29 : 6) * DAY_MS,
						),
					).toISOString();
		const to = snapshot.periodEnd < nowIso ? snapshot.periodEnd : nowIso;
		if (from >= to) return [];

		const rows = await listDailyCreditUsage(context.db, {
			organizationId,
			from,
			to,
			periodStart: snapshot.periodStart,
		});
		const allowance = monthlyAllowanceCredits(snapshot);
		const days = new Map<
			string,
			{
				day: string;
				aiPercent: number;
				toolRunPercent: number;
				toolPercent: number;
			}
		>();
		for (
			let at = Date.parse(from.slice(0, 10));
			at < Date.parse(to);
			at += DAY_MS
		) {
			const day = new Date(at).toISOString().slice(0, 10);
			days.set(day, { day, aiPercent: 0, toolRunPercent: 0, toolPercent: 0 });
		}
		for (const row of rows) {
			const day = days.get(row.day);
			if (!day || allowance === 0) continue;
			const key =
				row.kind === "ai"
					? "aiPercent"
					: row.kind === "code_run"
						? "toolRunPercent"
						: "toolPercent";
			day[key] = (row.credits * 100) / allowance;
		}
		return [...days.values()];
	});

const agentUsageDays = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 };

/**
 * A request's Postgres scope opens at most three connections, and a query
 * that waits 10 s for one fails ("Postgres pool wait timed out", 18 Dec
 * 2026). The runner usage batch holds one connection for seconds, so the
 * other reads share the remaining two here instead of queueing in the pool.
 */
const SHARED_DB_READS = 2;
/** Cloudflare, Bedrock and credit-pool readings are dropped after this. */
const SIDE_READ_BUDGET_MS = 6_000;

export const getAgentUsageContract = os.getAgentUsage
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context, input }) => {
		const orgId = requireOrgId(context);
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
					read,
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
		// Started first, so they take the shared slots ahead of the side reads.
		const required = Promise.all([
			readOrganizationAttemptPricing(context, orgId).then((attemptPricing) =>
				readRunnerUsage(context.db, {
					orgId,
					from,
					to,
					hourly,
					attemptPricing,
					unpricedBefore: input.unpricedCursor,
				}),
			),
			shared(() => listDispatcherHealthReports(context.db, orgId)),
			shared(() => listWorkOverEstimate(context.db, { orgId, from, to })),
			managed
				? shared(() =>
						listCreditUsageBuckets(context.db, {
							organizationId: orgId,
							from,
							to,
							hourly,
						}),
					)
				: [],
			managed
				? shared(() =>
						getCreditPoolSnapshot(context.db, {
							organizationId: orgId,
							now: to,
						}),
					)
				: null,
			shared(() =>
				summarizeWorkAttemptOutcomes(context.db, {
					orgId,
					since: from,
					until: to,
					limit: 1000,
					includeProjectCosts: true,
				}),
			),
			shared(() => getOrgVertexImageUsage(context.db, orgId, { from, to })),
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
					? import("../../../lib/cloudflare-usage-report").then(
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
		const limits = new Map<string, RunnerPlanUsage>();
		const addReading = (key: string, reading: RunnerPlanUsage) => {
			const latest = limits.get(key);
			if (
				reading.observedAt <= now &&
				(!latest || reading.observedAt > latest.observedAt)
			)
				limits.set(key, reading);
		};
		for (const report of reports) {
			for (const [provider, reading] of Object.entries(
				report.duty?.planUsage ?? {},
			)) {
				addReading(provider, reading);
			}
			for (const provider of report.duty?.providers ?? []) {
				if (provider.planUsage)
					addReading(`host:${report.reporterId}:${provider.id}`, {
						...provider.planUsage,
						label: provider.name,
					});
			}
		}
		if (pool) {
			const allowance = monthlyAllowanceCredits(pool);
			const durationMinutes =
				(Date.parse(pool.periodEnd) - Date.parse(pool.periodStart)) / 60_000;
			limits.set("tedix-credits", {
				source: "billing",
				observedAt: now,
				windows: [
					{
						name: "Monthly allowance",
						usedPercent:
							allowance > 0
								? Math.min(100, (pool.usedCredits * 100) / allowance)
								: undefined,
						resetAt: Date.parse(pool.periodEnd),
						durationMinutes:
							durationMinutes > 0 ? Math.round(durationMinutes) : undefined,
					},
				],
			});
		}
		const projectCosts = new Map(
			outcomes.projectCosts?.map((row) => [
				row.projectId,
				row.costPerCompletedItemUsd,
			]),
		);
		return {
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
			limits: Object.fromEntries(limits),
			providerCreditPools,
		};
	});
