import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { BillingOverviewSchema } from "@tedix/api-contract/schemas/billing";
import { providerDeploymentScope } from "@tedix/api-contract/schemas/provider-execution";
import type {
	WalletCreditRuns,
	WalletCreditRunsInput,
} from "@tedix/api-contract/schemas/billing-wallet";
import { createDbQueryClient } from "@tedix/db/query-client";
import { buildProviderExecutionInsertStatement } from "@tedix/db/queries/provider-executions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { overlappingLogPartitions } from "@tedix/db/utils/log-store";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
const storage = vi.hoisted(() => ({
	coverage: vi.fn(),
	daily: vi.fn(),
	snapshot: vi.fn(),
	tedis: vi.fn(),
	members: vi.fn(),
	memberTopUps: vi.fn(),
	builders: vi.fn(),
	agents: vi.fn(),
	agentPrice: vi.fn(),
	meters: vi.fn(),
}));
vi.mock("@tedix/db/queries/billing/dashboard", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/billing/dashboard")>()),
	listDailyCreditUsage: storage.daily,
}));
vi.mock(
	"@tedix/db/queries/billing/workstation-cost-coverage",
	async (original) => ({
		...(await original<
			typeof import("@tedix/db/queries/billing/workstation-cost-coverage")
		>()),
		getWorkstationCostCoverage: storage.coverage,
	}),
);
vi.mock("@tedix/db/queries/billing/active-agents", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/billing/active-agents")
	>()),
	listActiveBillingAgents: storage.agents,
	getPlanAgentPricing: storage.agentPrice,
}));
vi.mock("@tedix/db/queries/billing/entitlements", () => ({
	getBillingEntitlement: async () => null,
}));
vi.mock("@tedix/db/queries/billing/meters", () => ({
	getOrgMeterRollup: storage.meters,
}));
vi.mock("@tedix/db/queries/billing/credit-pool", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/billing/credit-pool")>()),
	getCreditPoolSnapshot: storage.snapshot,
}));
vi.mock("@tedix/db/queries/billing/credit-limits", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/billing/credit-limits")
	>()),
	listCreditNotices: async () => [
		{ threshold: 80, reachedAt: "2026-09-18T00:00:00.000Z" },
	],
	listCreditSubjectUsage: async (
		_db: unknown,
		input: { subjectKind: "tedi" | "member" },
	) =>
		input.subjectKind === "tedi"
			? [
					{
						subjectKey: "tedi-1",
						usedCredits: 9_000,
						monthlyCapCredits: 10_000,
					},
				]
			: [
					{
						subjectKey: "member-sub",
						usedCredits: 3_000,
						monthlyCapCredits: 2_500,
						usesDefaultCap: true,
						topUpCredits: 1_000,
					},
				],
}));
vi.mock(
	"@tedix/db/queries/billing/member-credit-top-ups",
	async (original) => ({
		...(await original<
			typeof import("@tedix/db/queries/billing/member-credit-top-ups")
		>()),
		listMemberCreditTopUps: storage.memberTopUps,
	}),
);
vi.mock("@tedix/db/queries/tedi-roster", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/tedi-roster")>()),
	getTedisByOrganization: storage.tedis,
}));
vi.mock("@tedix/db/queries/member-memberships", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/member-memberships")>()),
	getMembersByOrganization: storage.members,
}));
vi.mock("@tedix/db/queries/member-seats", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/member-seats")>()),
	countActiveBuilderSeats: storage.builders,
}));
import { billingContractRouter } from "./billing";
const org = "5eed0033-0000-4000-8000-000000000033";
const coverage = {
	periodStart: "2026-09-01T00:00:00.000Z",
	periodEnd: "2026-10-01T00:00:00.000Z",
	observedAt: "2026-09-20T00:00:00.000Z",
	unit: "compute_seconds",
	basis: "recorded_lease_end_wall_clock",
	status: "none",
	knownAttributedCostMicros: null,
	total: { rowCount: 0, leaseSeconds: 0 },
	reconciled: { rowCount: 0, leaseSeconds: 0 },
	pending: { rowCount: 0, leaseSeconds: 0 },
	unproven: { rowCount: 0, leaseSeconds: 0 },
};
const memberTopUp = {
	credits: 1_000,
	grantedBy: "billing-admin",
	reason: "Additional project credits",
	createdAt: "2026-09-18T00:00:00.000Z",
};
function context(): BaseContext {
	return {
		authType: "apikey",
		organizationId: org,
		userRole: "owner",
		apiKey: {
			id: "key",
			name: "fictional",
			organizationId: org,
			scopes: ["billing:read"],
		},
		db: {},
		env: {
			ENVIRONMENT: "test",
			TEDIX_STRIPE_MODE: "test",
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
			DB: {},
		},
		headers: new Headers(),
		url: new URL("https://api.example.test/rpc/billing"),
	} as BaseContext;
}
function client(ctx = context()) {
	return createRouterClient(billingContractRouter, { context: ctx });
}
describe("credits and workstation coverage in the billing overview", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		storage.meters.mockResolvedValue({ meters: [] });
		storage.builders.mockResolvedValue(2);
		storage.coverage.mockResolvedValue(coverage);
		storage.snapshot.mockResolvedValue({
			organizationId: org,
			planVersionId: "growth-credits-v1",
			planKey: "growth",
			planName: "Growth",
			planPriceMicros: 200_000_000,
			status: "active",
			billingMode: "trial",
			stripeEnvironment: null,
			stripeCustomerId: null,
			periodStart: coverage.periodStart,
			periodEnd: coverage.periodEnd,
			planIncludedCredits: 15_000,
			includedCreditsOverride: null,
			defaultMemberCapCredits: 2_500,
			includedCredits: 15_000,
			usedCredits: 12_000,
			includedUsedCredits: 12_000,
			remainingIncludedCredits: 3_000,
			topUpUsedCredits: 0,
			topUpCredits: 1_000,
			breakdown: { ai: 11_000, toolRuns: 500, services: 500 },
			heldCredits: 0,
			availableCredits: 4_000,
			payAsYouGo: {
				allowed: true,
				enabled: false,
				monthlyCapMicros: null,
				spentMicros: 0,
				usedCredits: 0,
			},
			creditFx: null,
			tediCap: null,
			tediUsedCredits: 0,
			memberCap: null,
			memberUsedCredits: 0,
		});
		storage.agents.mockResolvedValue([
			{
				kind: "tedi",
				id: "tedi-1",
				name: "Research",
				lastActivityAt: "2026-09-18T00:00:00.000Z",
			},
			{
				kind: "external_agent",
				id: "ext-1",
				name: "Devin local",
				lastActivityAt: "2026-09-17T00:00:00.000Z",
			},
		]);
		storage.agentPrice.mockResolvedValue({
			activeAgentMicros: 15_000_000,
			activeAgentVolume: null,
		});
		storage.tedis.mockResolvedValue([{ id: "tedi-1", name: "Research" }]);
		storage.memberTopUps.mockResolvedValue([
			{ userId: "member-sub", ...memberTopUp },
		]);
		storage.members.mockResolvedValue([
			{
				descopeUserId: "member-sub",
				name: "Admin",
				email: "admin@example.test",
			},
		]);
	});
	it("reports each activity's daily share of monthly credits", async () => {
		storage.daily.mockResolvedValue([
			{ day: "2026-09-01", kind: "ai", credits: 11_000 },
			{ day: "2026-09-18", kind: "code_run", credits: 400 },
			{ day: "2026-09-18", kind: "service", credits: 600 },
		]);
		const ctx = context();
		const days = await client(ctx).getDailyUsage({ window: "month" });
		expect(days[0]).toMatchObject({ day: "2026-09-01", aiPercent: 68.75 });
		expect(days[17]).toMatchObject({
			day: "2026-09-18",
			toolRunPercent: 2.5,
			toolPercent: 3.75,
		});
		expect(storage.daily).toHaveBeenCalledWith(
			ctx.db,
			expect.objectContaining({
				organizationId: org,
				periodStart: coverage.periodStart,
			}),
		);
	});

	it("reports the credits used each day on a plan with no included credits", async () => {
		storage.snapshot.mockResolvedValue({
			...(await storage.snapshot()),
			planIncludedCredits: 0,
			includedCredits: 0,
			includedUsedCredits: 0,
			remainingIncludedCredits: 0,
			topUpCredits: 0,
			usedCredits: 88,
			payAsYouGo: {
				allowed: true,
				enabled: true,
				monthlyCapMicros: 50_000_000,
				spentMicros: 880_000,
				usedCredits: 88,
			},
		});
		storage.daily.mockResolvedValue([
			{ day: "2026-09-18", kind: "ai", credits: 84 },
			{ day: "2026-09-18", kind: "service", credits: 4 },
		]);
		const days = await client().getDailyUsage({ window: "month" });
		expect(days[17]).toEqual({
			day: "2026-09-18",
			aiPercent: 0,
			toolRunPercent: 0,
			toolPercent: 0,
			aiCredits: 84,
			toolRunCredits: 0,
			toolCredits: 4,
		});
	});

	it("uses canonical org and snapshot window and publishes required coverage separately", async () => {
		const ctx = context();
		const result = await client(ctx).getOverview();
		const window = {
			organizationId: org,
			periodStart: coverage.periodStart,
			periodEnd: coverage.periodEnd,
		};
		expect(storage.coverage).toHaveBeenCalledExactlyOnceWith(ctx.db, window);
		expect(storage.agents).toHaveBeenCalledExactlyOnceWith(ctx.db, window);
		expect(storage.builders).toHaveBeenCalledExactlyOnceWith(ctx.db, org);
		expect(result.builderCount).toBe(2);
		expect(BillingOverviewSchema.parse(result).workstationCostCoverage).toEqual(
			coverage,
		);
		expect(result.agents).toMatchObject({
			activeCount: 2,
			amountMicros: 30_000_000,
		});
		expect(storage.memberTopUps).toHaveBeenCalledExactlyOnceWith(ctx.db, {
			organizationId: org,
			periodStart: coverage.periodStart,
		});
		expect(storage.agentPrice).toHaveBeenCalledExactlyOnceWith(
			ctx.db,
			"growth-credits-v1",
		);
		expect(result.credits).toMatchObject({
			tedis: [{ tediId: "tedi-1", name: "Research", usedCredits: 9_000 }],
			members: [{ userId: "member-sub", name: "Admin", topUps: [memberTopUp] }],
		});
		// The fixture's September period is over, so the overview says so.
		expect(result.admission).toEqual({
			available: false,
			blockingReason: "billing_period_inactive",
			unblockAction: "none",
		});
	});

	it("keeps the tool-run count but shows the remaining tool-run credits after a reset", async () => {
		const snapshot = await storage.snapshot();
		storage.snapshot.mockResolvedValue({
			...snapshot,
			breakdown: { ai: 0, toolRuns: 3, services: 0 },
			usedCredits: 3,
		});
		storage.meters.mockResolvedValue({
			meters: [
				{
					id: "tool_runs",
					used: 11_000,
					included: 1_000,
					chargedCredits: 1_000,
				},
			],
		});
		const { credits } = await client().getOverview();
		expect(credits.meters).toMatchObject([
			{
				id: "tool_runs",
				used: 11_000,
				included: 1_000,
				chargedCredits: credits.breakdown.toolRuns,
			},
		]);
	});

	it("names every run for an owner, only their own for other members, and none for an agent", async () => {
		const { db, engine } = await migratedCoreFixture();
		await seedCoreOrganizations(db, org, "other-org");
		await engine.query(
			`INSERT INTO work_items (id, org_id, title, admission_spec_revision, created_at)
			 VALUES ('local-work', $1, 'Draft the report', 'test', $2),
			        ('foreign-work', 'other-org', 'Private title', 'test', $2)`,
			[org, coverage.observedAt],
		);
		const identity = {
			provider: "azure-openai",
			requestModel: "test-model",
			gatewayAccountId: "account",
			gatewayId: "gateway",
			transportKind: "gateway-https",
			apiKind: "azure-responses",
			providerResource: "resource",
			providerOrigin: "https://resource.openai.azure.com",
			deployment: "test-model",
		} as const;
		for (const [id, organizationId, workItemId, holdId] of [
			["matched", org, "local-work", "hold-1"],
			["wrong-hold", org, "local-work", "different-hold"],
			["foreign-work", org, "foreign-work", "hold-3"],
			["foreign-org", "other-org", "foreign-work", "hold-4"],
		] as const) {
			await buildProviderExecutionInsertStatement(db, {
				...identity,
				id,
				organizationId,
				workItemId,
				billingReservationId: holdId,
				settlementMode: "managed",
				idempotencyKey: id,
				source: "kernel",
				deploymentScope: providerDeploymentScope(identity),
				authorizedAt: coverage.periodStart,
				sendBefore: coverage.observedAt,
			});
		}
		const at = Date.parse(coverage.observedAt);
		const run = (idempotencyKey: string, index: number) => ({
			runId: `run-${index + 1}`,
			source: null,
			tediId: null,
			userId: "member-sub",
			calls: 1,
			holdId: `hold-${index + 1}`,
			idempotencyKey,
			ranAt: at,
		});
		const wallet = vi.fn(
			async (
				_org: string,
				_route: string,
				_input: WalletCreditRunsInput,
			): Promise<WalletCreditRuns> => ({
				pending: {
					items: [
						"matched",
						"wrong-hold",
						"foreign-work",
						"foreign-org",
						"missing",
					].map((key, index) => ({
						...run(key, index),
						estimatedCredits: 1,
						reportedAt: at,
					})),
					hasMore: false,
				},
				charged: {
					items: [
						{
							...run("matched", 0),
							estimatedCredits: 2,
							chargedCredits: 3,
							chargedAt: at,
						},
					],
					hasMore: false,
					since: at,
				},
			}),
		);
		const ctx = context();
		ctx.db = db;
		const owner: BaseContext = {
			...ctx,
			authType: "user",
			apiKey: undefined,
			user: { sub: "user-1", roles: [], permissions: ["billing:read"] },
			organizationMembership: {
				organizationId: org,
				id: "member-1",
				userId: "canonical-1",
				descopeUserId: "user-1",
				subject: "user-1",
				status: "active",
				role: "owner",
				kind: "human",
				customPermissions: null,
			},
		};
		ctx.env.MCP_SERVICE = {
			wallet,
		} as unknown as BaseContext["env"]["MCP_SERVICE"];
		const all = await client(owner).getCreditRuns();
		expect(all.scope).toBe("organization");
		expect(
			all.pending.items.map(({ kind, title, workItemId, person }) => ({
				kind,
				title,
				workItemId,
				person,
			})),
		).toEqual([
			{
				kind: "work",
				title: "Draft the report",
				workItemId: "local-work",
				person: "Admin",
			},
			...Array.from({ length: 4 }, () => ({
				kind: "chat",
				title: null,
				workItemId: null,
				person: "Admin",
			})),
		]);
		expect(all.charged.items).toMatchObject([
			{
				title: "Draft the report",
				estimatedCredits: 2,
				chargedCredits: 3,
				chargedAt: coverage.observedAt,
			},
		]);
		expect(wallet.mock.lastCall).toEqual([
			org,
			"credit-runs",
			{ periodStart: coverage.periodStart, userId: null },
		]);

		await expect(
			client({ ...owner, ownerHostSessionId: "agent" }).getCreditRuns(),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(client(ctx).getCreditRuns()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(wallet).toHaveBeenCalledTimes(1);

		for (const caller of [
			{ ...owner, crossTenantOverrideActive: true },
			...(["admin", "member"] as const).map((role) => ({
				...owner,
				userRole: role,
				organizationMembership: { ...owner.organizationMembership!, role },
			})),
		]) {
			expect((await client(caller).getCreditRuns()).scope).toBe("own");
			expect(wallet.mock.lastCall?.[2]).toEqual({
				periodStart: coverage.periodStart,
				userId: "user-1",
			});
		}
		wallet.mockRejectedValueOnce(new Error("wallet unavailable"));
		await expect(client(owner).getCreditRuns()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	it("shares sealed log ranges so a new isolate wakes no out-of-period shard", async () => {
		const shared = new Map<string, string>();
		const kv = {
			get: async (key: string) => JSON.parse(shared.get(key) ?? "null"),
			put: async (key: string, value: string) => void shared.set(key, value),
		};
		const shard = (state: string, to: string | null) => {
			const sqlite = new DatabaseSync(":memory:");
			sqlite.exec(
				"CREATE TABLE log_partition (id TEXT, state TEXT, from_ts TEXT, to_ts TEXT, created_at TEXT)",
			);
			sqlite
				.prepare("INSERT INTO log_partition VALUES ('range', ?, ?, ?, ?)")
				.run(state, "1970-01-01T00:00:00.000Z", to, "2026-08-01");
			return sqlite;
		};
		const shards = {
			LOGS_DB_1: shard("sealed", "2026-08-31T23:59:59.999Z"),
			LOGS_DB_2: shard("sealed", "2026-09-10T00:00:00.000Z"),
			LOGS_DB_3: shard("active", null),
		};
		/** Each call uses new bindings, as a new isolate does. */
		const overview = async () => {
			const woken: string[] = [];
			let searched: string[] = [];
			const bindings = Object.entries(shards).map(([binding, sqlite]) => ({
				binding,
				d1: createD1Facade(sqlite, { onPrepare: () => woken.push(binding) }),
			}));
			storage.agents.mockImplementationOnce(async (_db, window) => {
				const partitions = bindings.map(({ binding, d1 }) => ({
					binding,
					db: createDbQueryClient(d1),
				}));
				const overlapping = await overlappingLogPartitions(partitions, {
					from: window.periodStart,
					to: window.periodEnd,
				});
				searched = partitions
					.filter(({ db }) => overlapping.includes(db))
					.map(({ binding }) => binding);
				return [];
			});
			const ctx = context();
			Object.assign(
				ctx.env,
				{ IDENTITY_ROUTING_KV: kv },
				Object.fromEntries(bindings.map(({ binding, d1 }) => [binding, d1])),
			);
			await client(ctx).getOverview();
			return { woken, searched };
		};
		const searched = ["LOGS_DB_2", "LOGS_DB_3"];
		expect(await overview()).toEqual({ woken: Object.keys(shards), searched });
		// An active range can still be sealed, so it is never shared.
		expect(await overview()).toEqual({ woken: ["LOGS_DB_3"], searched });
	});
	it("cannot publish a fresh zero when coverage query rejects", async () => {
		storage.coverage.mockRejectedValueOnce(new Error("coverage read failed"));
		await expect(client().getOverview()).rejects.toThrow(
			"coverage read failed",
		);
	});
	it("retains managed settlement boundary", async () => {
		const ctx = context();
		ctx.env.TEDIX_BILLING_SETTLEMENT_MODE = "external";
		await expect(client(ctx).getOverview()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(storage.coverage).not.toHaveBeenCalled();
	});
	it("does not alias missing org to account-wide rows", async () => {
		const ctx = context();
		ctx.organizationId = undefined;
		await expect(client(ctx).getOverview()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(storage.coverage).not.toHaveBeenCalled();
	});
});
