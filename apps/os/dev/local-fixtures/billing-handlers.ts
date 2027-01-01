/**
 * Local fixture handlers: Billing, usage, MCP payment and compute
 * procedures.
 */

import type {
	BillingCreditRuns,
	CreditRun,
} from "@tedix/api-contract/schemas/billing-credit-runs";
import {
	buildCostDrilldown,
	type CostPeriod,
} from "../../../api/src/rpc/routers/usage-ledger/drilldown";
import { normalizeLedgerRows } from "../../../api/src/rpc/routers/usage-ledger/normalize";
import { TEDIS } from "./tedis";
import {
	CALL_COSTS,
	CREDIT_PERIOD_END,
	CREDIT_PERIOD_START,
	CREDIT_PLANS,
	CREDIT_TOP_UP_PACKS,
	CURRENT_CREDIT_PLAN,
	creditUsage,
	MCP_PAYMENT_EVENTS,
	MCP_PAYMENT_POLICIES,
} from "./billing";
import { fid, ORG_ID, RpcError, T4, T5, TEDI_JUNO, TEDI_MILES } from "./core";
import { state } from "./state";
import { weeklyUsageFixture } from "./weekly-usage";
import { WORK_ITEMS } from "./work";

/** Two runs still estimated, and three charged since; newest first. */
function creditRuns(): BillingCreditRuns {
	const ago = (minutes: number) =>
		new Date(Date.now() - minutes * 60_000).toISOString();
	const run = (
		n: number,
		ranMinutesAgo: number,
		named: Partial<CreditRun>,
	): CreditRun => ({
		runId: `${n}c41f0e2-7a90-4b6d-8d15-3e9a5f20c7b1`,
		kind: "work",
		title: null,
		workItemId: null,
		source: null,
		tedi: null,
		person: "Maya Chen",
		calls: 1,
		ranAt: ago(ranMinutesAgo),
		...named,
	});
	const work = WORK_ITEMS[0]!;
	const task = { title: work.title, workItemId: work.id };
	return {
		scope: "organization",
		pending: {
			items: [
				{
					...run(1, 4, { ...task, tedi: "Miles", calls: 6 }),
					estimatedCredits: 14,
					reportedAt: ago(3),
				},
				{
					...run(2, 9, { kind: "chat" }),
					estimatedCredits: 4,
					reportedAt: ago(8),
				},
			],
			hasMore: false,
		},
		charged: {
			items: [
				{
					...run(3, 21, { kind: "tedi", tedi: "Juno", person: null, calls: 3 }),
					estimatedCredits: 9,
					chargedCredits: 11,
					chargedAt: ago(12),
				},
				{
					...run(4, 190, { ...task, tedi: "Miles", calls: 12 }),
					estimatedCredits: 22,
					chargedCredits: 22,
					chargedAt: ago(15),
				},
				{
					...run(5, 400, {
						runId: null,
						kind: "background",
						source: "capability-distill",
						person: null,
					}),
					estimatedCredits: null,
					chargedCredits: 1,
					chargedAt: ago(380),
				},
			],
			hasMore: false,
			since: ago(48 * 60),
		},
	};
}

const usageResetGrants: Array<{
	id: string;
	organizationId: string;
	grantedAt: string;
	expiresAt: string;
	reason: string | null;
	usedAt: string | null;
}> = [];

function usageResetsView(organizationId: string = ORG_ID) {
	const now = new Date().toISOString();
	const rows = usageResetGrants.filter(
		(row) => row.organizationId === organizationId,
	);
	const resets = rows.map(({ organizationId: _, ...row }) => ({
		...row,
		status: row.usedAt
			? ("used" as const)
			: row.expiresAt > now
				? ("available" as const)
				: ("expired" as const),
	}));
	return {
		available: resets.filter((reset) => reset.status === "available"),
		history: resets
			.flatMap((reset) => [
				{ kind: "received" as const, at: reset.grantedAt, resetId: reset.id },
				...(reset.usedAt
					? [{ kind: "used" as const, at: reset.usedAt, resetId: reset.id }]
					: []),
			])
			.reverse(),
	};
}

export const billingHandlers: Record<string, (input: never) => unknown> = {
	"tediUsage/getCallCosts": (input: {
		tediId: string;
		period?: "24h" | "7d" | "30d";
	}) => {
		const rows = CALL_COSTS.filter((row) => row.tediId === input.tediId);
		const priced = rows.filter(
			(row) => row.dataQuality === "ok" && row.estimatedCostUsd !== null,
		);
		const knownSubtotalUsd = priced.reduce(
			(sum, row) => sum + row.estimatedCostUsd!,
			0,
		);
		const unpriced = rows.length - priced.length;
		return {
			tediId: input.tediId,
			period: input.period ?? "7d",
			costs: rows,
			summary: [
				{
					knownSubtotalUsd,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: priced.length,
					unpricedRowCount: unpriced,
					unpricedTokens: unpriced * 22300,
					costCompleteness:
						priced.length === 0
							? ("unknown" as const)
							: unpriced > 0
								? ("partial" as const)
								: ("complete" as const),
					model: "claude-sonnet-4-5",
					provider: "anthropic",
					providerResource: null,
					deployment: null,
					totalInputTokens: rows.length * 12_400,
					totalOutputTokens: rows.length * 1_900,
					totalCacheReadTokens: rows.length * 8_000,
					totalCacheWriteTokens: 0,
					totalTokens: rows.length * 22_300,
					totalCostUsd: unpriced > 0 ? null : knownSubtotalUsd,
					snapshotCount: rows.length,
				},
			],
			sourceSummary: [
				{
					knownSubtotalUsd,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: priced.length,
					unpricedRowCount: unpriced,
					unpricedTokens: unpriced * 22300,
					costCompleteness:
						priced.length === 0
							? ("unknown" as const)
							: unpriced > 0
								? ("partial" as const)
								: ("complete" as const),
					source: "ai-gateway-log",
					sessionType: "tedi",
					totalInputTokens: rows.length * 12_400,
					totalOutputTokens: rows.length * 1_900,
					totalCacheReadTokens: rows.length * 8_000,
					totalCacheWriteTokens: 0,
					totalTokens: rows.length * 22_300,
					totalCostUsd: unpriced > 0 ? null : knownSubtotalUsd,
					rowCount: rows.length,
				},
			],
		};
	},
	/**
	 * Compute posture. Deliberately NOT a clean, fully-labeled reading: the dev
	 * lane exercises the honest states, so this window carries a quarantined
	 * bucket and an unknown-basis bucket beside the estimate, reports credential
	 * health as `unattested` (nothing stores a passing probe) and provider health
	 * as `unknown`, and reports D1 as the sole admission authority. Every literal below is
	 * written out rather than imported because vite.config.ts loads this module
	 * under raw Node, where package subpaths do not resolve.
	 */
	"osCompute/posture": (input: { window?: "24h" | "7d" | "30d" }) => {
		const window = input.window ?? "7d";
		const days = window === "24h" ? 1 : window === "7d" ? 7 : 30;
		const to = new Date();
		const from = new Date(to.getTime() - days * 24 * 60 * 60 * 1000);
		return {
			window,
			from: from.toISOString(),
			to: to.toISOString(),
			freshness: {
				state: "ingestion_pending" as const,
				lastRowAt: T4,
				staleMinutes: 42,
				rowsLast24h: 4,
				rowsLast30d: 6,
				detail:
					"The cost ledger ingests every 15 minutes; work newer than the last tick is not counted yet.",
			},
			spend: {
				pricedRowCount: 4,
				unpricedRowCount: 2,
				unpricedTokens: 44600,
				costCompleteness: "partial" as const,
				rowCount: 6,
				totalTokens: 111_500,
				quarantinedTokens: 22_300,
				quarantinedRowCount: 1,
				provenanceFloor: "unknown" as const,
			},
			provenance: [
				{
					provenance: "pricing_table_estimate" as const,
					rowCount: 4,
					totalTokens: 89_200,
				},
				{
					provenance: "unknown" as const,
					rowCount: 1,
					totalTokens: 22_300,
				},
				{
					provenance: "quarantined" as const,
					rowCount: 1,
					totalTokens: 22_300,
				},
			],
			budget: {
				configured: true,
				includedCredits: creditUsage.includedCredits,
				usedCredits: creditUsage.usedCredits,
				heldCredits: 40,
				topUpCredits: creditUsage.topUpCredits,
				availableCredits:
					creditUsage.remainingIncludedCredits + creditUsage.topUpCredits,
				entitlementActive: true,
				detail:
					"Copied from the canonical credit pool the admission path reads; available already nets out credits held by calls in flight.",
			},
			routing: {
				modelRef: "azure-openai/gpt-5.6-luna",
				selectedBy: "org_default" as const,
				detail:
					"No tedi is named, so the chat slot resolves to the deployment default deployment.",
				allowedCount: 6,
				deniedCount: 2,
				wiredProviders: ["azure-openai", "workers-ai"],
				observedProviders: ["anthropic"],
				fallbackDetail:
					"Calls in this window were served by anthropic while the model catalog selects azure-openai/gpt-5.6-luna. Runtime fallback is not recorded durably — the only breaker is an in-memory, per-isolate circuit in the Agent runtime — so the reason and the time of the switch are unknown.",
			},
			credentialHealth: {
				scope: "platform_ai_gateway" as const,
				status: "unattested" as const,
				observedAt: T4,
				detail:
					"No open credential-drift condition and no fresh ingestion to evidence the credentials. Nothing stores a passing probe, so credential health is unattested here — not healthy.",
			},
			providerHealth: {
				status: "unknown" as const,
				detail:
					"No durable provider-health signal exists. The only breaker is an in-memory, per-isolate circuit inside the Agent runtime, unreadable from the control plane — so provider health is unknown here, not healthy.",
			},
			admissionPolicy: {
				state: "d1_authoritative" as const,
				allowedModelTiers: null,
				detail:
					"D1 is the sole inference-admission authority. Monthly credits are checked atomically with reservations; AI Gateway only records provider usage and cost.",
			},
			attribution: {
				unattributedTokens: 22_300,
				unattributedRowCount: 1,
				unattributedQuarantinedRowCount: 0,
				orphanedRowsVisible: false as const,
				detail:
					"Unattributed rows that still carry this organization. Rows with no organization at all are invisible to every org-scoped read, so this is a floor on unattributed spend, never a total.",
			},
		};
	},
	"billing/listPlans": () => CREDIT_PLANS,
	"billing/previewCheckout": (input: { tier: string }) => {
		const plan = CREDIT_PLANS.find((option) => option.key === input.tier);
		if (!plan) throw new RpcError("BAD_REQUEST", `Invalid tier: ${input.tier}`);
		const activeAgents = ["Ops", "Research", "Devin local"];
		const builders = 1 - plan.pricing.includedBuilderSeats;
		const lines = [
			{
				kind: "plan" as const,
				quantity: 1,
				amountMinor: plan.priceMicros / 1e4,
			},
			{
				kind: "builder_seat" as const,
				quantity: builders,
				amountMinor: (builders * plan.pricing.builderSeatMicros) / 1e4,
			},
			{
				kind: "active_agent" as const,
				quantity: activeAgents.length,
				amountMinor:
					(activeAgents.length * plan.pricing.activeAgentMicros) / 1e4,
			},
		].filter((line) => line.quantity > 0);
		return {
			planName: plan.name,
			currency: plan.currency,
			dueTodayMinor: lines.reduce((sum, line) => sum + line.amountMinor, 0),
			lines,
			activeAgents,
			payAsYouGo: plan.allowOverage,
		};
	},
	"billing/listTopUpPacks": () => CREDIT_TOP_UP_PACKS,
	"billing/getDailyUsage": (input: { window: "month" | "30d" | "7d" }) => {
		const end = new Date();
		end.setUTCHours(0, 0, 0, 0);
		const start = new Date(CREDIT_PERIOD_START);
		const days = [];
		for (
			let day = new Date(start);
			day <= end;
			day.setUTCDate(day.getUTCDate() + 1)
		) {
			days.push(day.toISOString().slice(0, 10));
		}
		const allowance = creditUsage.includedCredits + creditUsage.topUpCredits;
		const { ai, toolRuns, services } = creditUsage.breakdown;
		const rows = days.map((day, index) => {
			const aiCredits = Math.round(
				(ai * (index % 2 ? 2 : 1)) /
					(days.length + Math.floor(days.length / 2)),
			);
			const toolRunCredits = Math.round(toolRuns / days.length);
			const toolCredits = Math.round(services / days.length);
			return {
				day,
				aiPercent: (aiCredits * 100) / allowance,
				toolRunPercent: (toolRunCredits * 100) / allowance,
				toolPercent: (toolCredits * 100) / allowance,
				aiCredits,
				toolRunCredits,
				toolCredits,
			};
		});
		return input.window === "month"
			? rows
			: rows.slice(input.window === "7d" ? -7 : -30);
	},
	/** Usage: two harnesses and three project buckets over the window, one unpriced run, no plan readings. */
	"billing/getAgentUsage": (input: {
		period: "24h" | "7d" | "30d" | "90d";
	}) => {
		const hours = { "24h": 24, "7d": 168, "30d": 720, "90d": 2160 }[
			input.period
		];
		const to = new Date();
		const from = new Date(to.getTime() - hours * 60 * 60 * 1000);
		const bucket = (hoursAgo: number) => {
			const at = new Date(to.getTime() - hoursAgo * 60 * 60 * 1000);
			at.setUTCMinutes(0, 0, 0);
			if (input.period !== "24h") at.setUTCHours(0);
			return at.toISOString();
		};
		const recent = [2, 20].map(bucket);
		return {
			from: from.toISOString(),
			to: to.toISOString(),
			groups: recent.flatMap((at, index) => [
				{
					harness: "claude-code",
					model: "claude-sonnet-4-5",
					bucket: at,
					basis: "metered_rate",
					runs: 3 + index,
					costUsd: 1.84 + index,
					input: 412_000,
					output: 38_000,
					cached: 260_000,
					cacheEligibleInput: 380_000,
				},
				{
					harness: "codex",
					model: "gpt-5-codex",
					bucket: at,
					basis: "subscription_share",
					runs: 2,
					costUsd: 0.92,
					input: 205_000,
					output: 21_000,
					cached: 120_000,
					cacheEligibleInput: 190_000,
				},
			]),
			unpriced: [
				{
					harness: "codex",
					model: null,
					attemptId: "sample-unpriced-attempt",
					workItemId: "00000070-0000-4000-8000-000000000001",
					startedAt: T4,
				},
			],
			// Sums to the groups above: 11 runs, $6.52.
			projects: [
				{
					projectId: fid("76", 1),
					name: "Platform operations",
					runs: 7,
					unpricedRuns: 0,
					costUsd: 4.68,
					costPerCompletedItemUsd: 1.17,
				},
				{
					projectId: fid("76", 2),
					name: "Growth experiments",
					runs: 2,
					unpricedRuns: 0,
					costUsd: 0.92,
					costPerCompletedItemUsd: 0.46,
				},
				{
					projectId: null,
					name: null,
					runs: 2,
					unpricedRuns: 0,
					costUsd: 0.92,
					costPerCompletedItemUsd: null,
				},
			],
			credits: recent.map((at) => ({ bucket: at, credits: 120 })),
			creditFx: null,
			limits: {},
			overEstimate: [],
			modelOutcomes: [
				{
					model: "claude-sonnet-4-5",
					attempts: 7,
					succeeded: 6,
					successRate: 6 / 7,
					costPerSuccessUsd: 0.78,
				},
			],
		};
	},
	"billing/listTopUpPurchases": () => [
		{
			id: "sample-pack-purchase",
			credits: 5000,
			purchasedAt: CREDIT_PERIOD_START,
			expiresAt: new Date(
				Date.parse(CREDIT_PERIOD_START) + 365 * 86_400_000,
			).toISOString(),
		},
	],
	"billing/getPaymentDetails": () => ({ email: null, method: null }),
	"billing/listInvoices": () => ({ invoices: [], nextCursor: null }),
	"billing/setCreditCaps": (input: {
		tediCaps?: Array<{ tediId: string; monthlyCapCredits: number | null }>;
		memberCaps?: Array<{ userId: string; monthlyCapCredits: number | null }>;
		defaultMemberCapCredits?: number | null;
	}) => {
		for (const cap of input.tediCaps ?? []) {
			const row = creditUsage.tedis.find((tedi) => tedi.tediId === cap.tediId);
			if (!row) throw new RpcError("NOT_FOUND", "Tedi not found");
			row.monthlyCapCredits = cap.monthlyCapCredits;
		}
		for (const cap of input.memberCaps ?? []) {
			const row = creditUsage.members.find(
				(member) => member.userId === cap.userId,
			);
			if (!row) throw new RpcError("NOT_FOUND", "Member not found");
			row.monthlyCapCredits = cap.monthlyCapCredits;
			row.usesDefaultCap = false;
		}
		if (input.defaultMemberCapCredits !== undefined) {
			creditUsage.defaultMemberCapCredits = input.defaultMemberCapCredits;
			for (const member of creditUsage.members) {
				member.usesDefaultCap =
					member.monthlyCapCredits === null &&
					input.defaultMemberCapCredits !== null;
				if (member.usesDefaultCap)
					member.monthlyCapCredits = input.defaultMemberCapCredits;
			}
		}
		return structuredClone(creditUsage);
	},
	"billing/topUpMember": (input: {
		userId: string;
		credits: number;
		reason?: string;
		idempotencyKey: string;
	}) => {
		const row = creditUsage.members.find(
			(member) => member.userId === input.userId,
		);
		if (!row) throw new RpcError("NOT_FOUND", "Member not found");
		if (!row.topUps.some((topUp) => topUp.reason === input.idempotencyKey)) {
			row.topUps.push({
				credits: input.credits,
				grantedBy: "dev-operator",
				reason: input.reason ?? null,
				createdAt: new Date().toISOString(),
			});
			row.topUpCredits += input.credits;
		}
		return structuredClone(creditUsage);
	},
	"billing/listUsageResets": (input?: { organizationId?: string }) =>
		usageResetsView(input?.organizationId),
	"billing/grantUsageReset": (input: {
		organizationId?: string;
		expiresAt: string;
		reason?: string;
		idempotencyKey?: string;
	}) => {
		const organizationId = input.organizationId ?? ORG_ID;
		const id = input.idempotencyKey
			? `${organizationId}:${input.idempotencyKey}`
			: crypto.randomUUID();
		if (usageResetGrants.some((row) => row.id === id))
			return usageResetsView(organizationId);
		usageResetGrants.push({
			id,
			organizationId,
			grantedAt: new Date().toISOString(),
			expiresAt: new Date(input.expiresAt).toISOString(),
			reason: input.reason ?? null,
			usedAt: null,
		});
		return usageResetsView(organizationId);
	},
	"billing/useUsageReset": () => {
		const now = new Date().toISOString();
		const grant = usageResetGrants.find(
			(row) =>
				row.organizationId === ORG_ID && !row.usedAt && row.expiresAt > now,
		);
		if (!grant) throw new RpcError("CONFLICT", "No usage reset is available");
		grant.usedAt = now;
		for (const row of [...creditUsage.tedis, ...creditUsage.members])
			row.usedCredits = 0;
		creditUsage.usedCredits -=
			creditUsage.includedCredits - creditUsage.remainingIncludedCredits;
		creditUsage.remainingIncludedCredits = creditUsage.includedCredits;
		return { resets: usageResetsView(), credits: structuredClone(creditUsage) };
	},
	"billing/resetCreditUsage": (input: {
		subjectKind: "tedi" | "member";
		subjectKey: string;
	}) => {
		const row =
			input.subjectKind === "tedi"
				? creditUsage.tedis.find((tedi) => tedi.tediId === input.subjectKey)
				: creditUsage.members.find(
						(member) => member.userId === input.subjectKey,
					);
		if (!row) throw new RpcError("NOT_FOUND", "Usage not found");
		row.usedCredits = 0;
		return structuredClone(creditUsage);
	},
	"billing/setPayAsYouGo": (input: {
		enabled: boolean;
		monthlyCapMicros: number | null;
	}) => {
		creditUsage.payAsYouGo = {
			...creditUsage.payAsYouGo,
			enabled: input.enabled,
			monthlyCapMicros: input.enabled ? input.monthlyCapMicros : null,
		};
		return structuredClone(creditUsage);
	},
	"billing/getCloudflareUsage": () => ({ cloudflare: null }),
	"billing/getWeeklyUsage": weeklyUsageFixture,
	"billing/getMyCredits": () => ({
		accountStatus: "active" as const,
		periodStart: CREDIT_PERIOD_START,
		periodEnd: CREDIT_PERIOD_END,
		usedCredits: 1_240,
		capCredits: 5_000,
		remainingCredits: 3_760,
		organizationTooLow: false,
	}),
	"billing/getCreditRuns": () => creditRuns(),
	"billing/getTediCredits": () => ({
		accountStatus: "active" as const,
		periodStart: CREDIT_PERIOD_START,
		periodEnd: CREDIT_PERIOD_END,
		usedCredits: 2_150,
		capCredits: 10_000,
		remainingCredits: 7_850,
	}),
	"billing/getOverview": () => ({
		stripeEnvironment: "test" as const,
		account: {
			status: "active" as const,
			billingMode: "trial" as const,
			periodStart: CREDIT_PERIOD_START,
			periodEnd: CREDIT_PERIOD_END,
			hasStripeCustomer: false,
		},
		plan: CURRENT_CREDIT_PLAN,
		agents: {
			activeCount: 3,
			unitPriceMicros: 15_000_000,
			amountMicros: 45_000_000,
			currency: "eur" as const,
			items: [
				{
					kind: "tedi" as const,
					id: "tedi-fixture-1",
					name: "Research",
					lastActivityAt: "2026-08-18T09:30:00.000Z",
				},
				{
					kind: "tedi" as const,
					id: "tedi-fixture-2",
					name: "Ops",
					lastActivityAt: "2026-08-15T14:05:00.000Z",
				},
				{
					kind: "external_agent" as const,
					id: "ext-fixture-1",
					name: "Devin local",
					lastActivityAt: "2026-08-11T07:45:00.000Z",
				},
			],
		},
		credits: structuredClone(creditUsage),
		admission: {
			available: true,
			blockingReason: null,
			unblockAction: "none" as const,
		},
		workstationCostCoverage: {
			periodStart: CREDIT_PERIOD_START,
			periodEnd: CREDIT_PERIOD_END,
			observedAt: CREDIT_PERIOD_START,
			unit: "compute_seconds" as const,
			basis: "recorded_lease_end_wall_clock" as const,
			status: "none" as const,
			knownAttributedCostMicros: null,
			total: { rowCount: 0, leaseSeconds: 0 },
			reconciled: { rowCount: 0, leaseSeconds: 0 },
			pending: { rowCount: 0, leaseSeconds: 0 },
			unproven: { rowCount: 0, leaseSeconds: 0 },
		},
	}),
	"orgUsage/getOrgUsage": (input: {
		organizationId: string;
		period?: "24h" | "7d" | "30d";
		window?: { from: string; to: string };
	}) => {
		if (input.organizationId !== ORG_ID)
			throw new RpcError("NOT_FOUND", "Organization not found");
		return {
			organization: {
				id: ORG_ID,
				name: state.organization.name,
				tier: "growth" as const,
				status: "active" as const,
			},
			period: input.period ?? ("30d" as const),
			window: input.window ?? {
				from: "2026-07-22T00:00:00.000Z",
				to: "2026-08-21T00:00:00.000Z",
			},
			totals: {
				totalTokens: 1_260_000,
				inputTokens: 940_000,
				outputTokens: 320_000,
				cacheReadTokens: 210_000,
				cacheWriteTokens: 45_000,
				estimatedCostUsd: 3.4,
				knownSubtotalUsd: 3.4,
				reviewedEstimateRowCount: 0,
				reviewedEstimateTokens: 0,
				reviewedEstimateMicros: 0,
				sourceRetiredRowCount: 0,
				pricedRowCount: 1,
				unpricedRowCount: 0,
				unpricedTokens: 0,
				costCompleteness: "complete" as const,
				activeTedis: 2,
			},
			planLimits: {
				includedCreditsPerMonth: creditUsage.includedCredits,
				currentMonthCredits: creditUsage.usedCredits,
				usagePct: creditUsage.usedCredits / creditUsage.includedCredits,
				maxTedis: 1,
				currentTedis: 2,
			},
			daily: [
				{
					date: "2026-08-11",
					totalTokens: 82_000,
					estimatedCostUsd: 0.19,
					knownSubtotalUsd: 0.19,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					inputTokens: 61_000,
					outputTokens: 21_000,
				},
				{
					date: "2026-08-12",
					totalTokens: 96_000,
					estimatedCostUsd: 0.24,
					knownSubtotalUsd: 0.24,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					inputTokens: 73_000,
					outputTokens: 23_000,
				},
				{
					date: "2026-08-13",
					totalTokens: 104_000,
					estimatedCostUsd: 0.27,
					knownSubtotalUsd: 0.27,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					inputTokens: 77_000,
					outputTokens: 27_000,
				},
				{
					date: "2026-08-14",
					totalTokens: 91_000,
					estimatedCostUsd: 0.22,
					knownSubtotalUsd: 0.22,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					inputTokens: 68_000,
					outputTokens: 23_000,
				},
				{
					date: "2026-08-15",
					totalTokens: 126_000,
					estimatedCostUsd: 0.31,
					knownSubtotalUsd: 0.31,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					inputTokens: 93_000,
					outputTokens: 33_000,
				},
				{
					date: "2026-08-16",
					totalTokens: 113_000,
					estimatedCostUsd: 0.28,
					knownSubtotalUsd: 0.28,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					inputTokens: 84_000,
					outputTokens: 29_000,
				},
				{
					date: "2026-08-17",
					totalTokens: 148_000,
					estimatedCostUsd: 0.38,
					knownSubtotalUsd: 0.38,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					inputTokens: 111_000,
					outputTokens: 37_000,
				},
				{
					date: "2026-08-18",
					totalTokens: 132_000,
					estimatedCostUsd: 0.34,
					knownSubtotalUsd: 0.34,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					inputTokens: 98_000,
					outputTokens: 34_000,
				},
				{
					date: "2026-08-19",
					totalTokens: 164_000,
					estimatedCostUsd: 0.51,
					knownSubtotalUsd: 0.51,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					inputTokens: 121_000,
					outputTokens: 43_000,
				},
				{
					date: "2026-08-20",
					totalTokens: 204_000,
					estimatedCostUsd: 0.66,
					knownSubtotalUsd: 0.66,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					inputTokens: 154_000,
					outputTokens: 50_000,
				},
			],
			tediBreakdown: [
				{
					tediId: TEDI_MILES,
					tediName: "Miles",
					tediSlug: "miles",
					totalTokens: 824_000,
					estimatedCostUsd: 2.37,
					knownSubtotalUsd: 2.37,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					cacheHitRate: 0.28,
				},
				{
					tediId: TEDI_JUNO,
					tediName: "Juno",
					tediSlug: "juno",
					totalTokens: 436_000,
					estimatedCostUsd: 1.03,
					knownSubtotalUsd: 1.03,
					reviewedEstimateRowCount: 0,
					reviewedEstimateTokens: 0,
					reviewedEstimateMicros: 0,
					sourceRetiredRowCount: 0,
					pricedRowCount: 1,
					unpricedRowCount: 0,
					unpricedTokens: 0,
					costCompleteness: "complete" as const,
					cacheHitRate: 0.19,
				},
			],
			modelBreakdown: [],
			sourceBreakdown: [],
		};
	},
	// --- MCP payment ledger (read-only) ---
	"mcpPayments/listEvents": (
		input:
			| {
					status?: "required" | "settled" | "rejected";
					appSlug?: string;
					toolId?: string;
					tediId?: string;
					limit?: number;
			  }
			| undefined,
	) => ({
		events: MCP_PAYMENT_EVENTS.filter(
			(event) =>
				(input?.status === undefined || event.status === input.status) &&
				(input?.appSlug === undefined || event.appSlug === input.appSlug) &&
				(input?.toolId === undefined || event.toolId === input.toolId) &&
				(input?.tediId === undefined || event.tediId === input.tediId),
		).slice(0, input?.limit ?? 100),
	}),
	"mcpPayments/getReceipt": (input: { id: string }) => {
		const receipt = MCP_PAYMENT_EVENTS.find(
			(event) => event.id === input.id && event.settled,
		);
		if (!receipt) throw new RpcError("NOT_FOUND", "Receipt not found");
		return {
			receipt,
			events: MCP_PAYMENT_EVENTS.filter(
				(event) => event.requirementId === receipt.requirementId,
			),
		};
	},
	"mcpPayments/spendSummary": (
		input:
			| {
					lastHours?: number;
					appSlug?: string;
					toolId?: string;
					tediId?: string;
			  }
			| undefined,
	) => {
		const settled = MCP_PAYMENT_EVENTS.filter(
			(event) =>
				event.settled &&
				(input?.appSlug === undefined || event.appSlug === input.appSlug) &&
				(input?.toolId === undefined || event.toolId === input.toolId) &&
				(input?.tediId === undefined || event.tediId === input.tediId),
		);
		const lastHours = input?.lastHours ?? 24;
		return {
			lastHours,
			since: new Date(Date.now() - lastHours * 3_600_000).toISOString(),
			summary: settled.map((event) => ({
				appSlug: event.appSlug,
				toolId: event.toolId,
				currency: event.currency,
				asset: event.asset,
				network: event.network,
				settledCount: 1,
				totalAmount: Number(event.amount),
				firstSettledAt: event.createdAt,
				lastSettledAt: event.createdAt,
			})),
			totals: settled.length
				? [
						{
							currency: settled[0]!.currency,
							asset: settled[0]!.asset,
							network: settled[0]!.network,
							settledCount: settled.length,
							totalAmount: settled.reduce(
								(sum, event) => sum + Number(event.amount),
								0,
							),
						},
					]
				: [],
		};
	},
	"mcpPayments/listPolicies": (
		input:
			| { appSlug?: string; toolId?: string; tediId?: string; limit?: number }
			| undefined,
	) => ({
		policies: MCP_PAYMENT_POLICIES.filter(
			(policy) =>
				(input?.appSlug === undefined || policy.appSlug === input.appSlug) &&
				(input?.toolId === undefined || policy.toolId === input.toolId) &&
				(input?.tediId === undefined || policy.tediId === input.tediId),
		).slice(0, input?.limit ?? 100),
	}),
	"orgUsage/getCostDrilldown": (input: SampleUsageInput) =>
		sampleUsage(input).drilldown,
	"orgUsage/getBillingLedger": (
		input: SampleUsageInput & { limit?: number },
	) => {
		const { rows, drilldown } = sampleUsage(input);
		const { organization, period, window, totals, billing, dataQuality } =
			drilldown;
		const limit = input.limit ?? 200;
		const page = rows.slice(0, limit);
		return {
			organization,
			period,
			window,
			totals,
			billing,
			dataQuality,
			pagination: {
				limit,
				returnedRows: page.length,
				totalRows: rows.length,
				hasMore: page.length < rows.length,
			},
			rows: page,
		};
	},
};

type SampleUsageInput = {
	organizationId: string;
	period?: CostPeriod;
	tediId?: string;
	model?: string;
	source?: string;
	sessionLimit?: number;
};

function sampleUsage(input: SampleUsageInput) {
	if (input.organizationId !== ORG_ID)
		throw new RpcError("NOT_FOUND", "Organization not found");
	const period = input.period ?? "7d";
	const days = period === "24h" ? 1 : period === "7d" ? 7 : 30;
	// Anchor the sample window to the fixture clock, like the calls themselves.
	const from = new Date(Date.parse(T5) - days * 86_400_000).toISOString();
	const rows = normalizeLedgerRows(
		CALL_COSTS.filter(
			(row) =>
				row.snapshotAt >= from &&
				row.snapshotAt <= T5 &&
				(!input.tediId || row.tediId === input.tediId) &&
				(!input.source || row.source === input.source) &&
				(!input.model ||
					row.model === input.model ||
					row.deployment === input.model),
		).map((row) => {
			const tedi = TEDIS.find((t) => t.id === row.tediId);
			return {
				...row,
				tediName: tedi?.name ?? null,
				tediSlug: tedi?.slug ?? null,
				orgId: ORG_ID,
				gatewayId: "sample",
				gatewayLogId: row.id,
				providerBaseUrl: null,
				billingReservationId: null,
				embeddedAttribution: null,
				usageKind: null,
				usageUnit: null,
				usageQuantity: null,
				callDurationMs: null,
				success: true,
				cached: false,
			};
		}),
	).sort(
		(a, b) =>
			b.snapshotAt.localeCompare(a.snapshotAt) || b.id.localeCompare(a.id),
	);
	return {
		rows,
		drilldown: {
			organization: {
				id: ORG_ID,
				name: state.organization.name,
				tier: "growth",
				status: "active",
			},
			period,
			window: { from, to: T5 },
			...buildCostDrilldown({
				rows,
				period,
				days,
				sessionLimit: input.sessionLimit ?? 50,
			}),
		},
	};
}
