import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { BillingConflictError } from "@tedix/db/queries/billing/credit-top-ups";
import * as billingDashboard from "@tedix/db/queries/billing/dashboard";
import * as callCosts from "@tedix/db/queries/tedi-usage-reports";
import {
	buildVertexCallCostRow,
	insertCallCosts,
} from "@tedix/db/queries/tedi-usage";
import * as attemptOutcomes from "@tedix/db/queries/work-items/attempt-outcomes";
import * as runnerUsage from "@tedix/db/queries/work-items/runner-usage";
import * as workCostVariance from "@tedix/db/queries/work-items/work-cost-variance";
import * as dispatcherHealth from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as scope from "@tedix/db/core-store/scope";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedUnchecked,
} from "../../../test/core-postgres";
import { PERSON_TERMINAL_HEADER } from "@tedix/api-contract/utils/billing-figure-tools";
import { TEDIX_CLI_OAUTH_CLIENT_ID } from "@tedix/auth/oauth-client-registration";
import type { BaseContext } from "../orpc";

const cloudflareCosts = vi.hoisted(() => vi.fn());
const cloudflareUsageReport = vi.hoisted(() => vi.fn());
vi.mock("../../lib/cloudflare-usage-report", () => ({
	readCloudflareUsageReport: cloudflareUsageReport,
}));
const platformCostMargin = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/billing/platform-cost-margin", () => ({
	getPlatformCostMargin: platformCostMargin,
}));
vi.mock("@tedix/db/queries/billing/cloudflare-costs", () => ({
	listCloudflareDailyCosts: cloudflareCosts,
}));

const internalPlanStorage = vi.hoisted(() => vi.fn());
const internalPlanEnd = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/billing/internal-plan", () => ({
	assignInternalPlan: internalPlanStorage,
	endInternalPlan: internalPlanEnd,
}));
const creditStorage = vi.hoisted(() => ({
	setAccountCredits: vi.fn(),
	setPayAsYouGo: vi.fn(),
	setCreditCaps: vi.fn(),
	grantMemberCreditTopUp: vi.fn(),
	setBillingServiceCreditControls: vi.fn(),
	resetOrganizationCreditUsage: vi.fn(),
	resetCreditSubjectUsage: vi.fn(),
	listCreditSubjectUsage: vi.fn(),
	getOrganizationRunnerPolicy: vi.fn(),
	getCreditPoolSnapshot: vi.fn(),
}));
vi.mock(
	"@tedix/db/queries/billing-service-credits/controls",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/billing-service-credits/controls")
		>()),
		setBillingServiceCreditControls:
			creditStorage.setBillingServiceCreditControls,
	}),
);
vi.mock("@tedix/db/queries/runner-policy", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationRunnerPolicy: creditStorage.getOrganizationRunnerPolicy,
}));
vi.mock("@tedix/db/queries/billing/credit-pool", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/billing/credit-pool")
	>()),
	getCreditPoolSnapshot: creditStorage.getCreditPoolSnapshot,
}));
vi.mock("@tedix/db/queries/billing/credit-limits", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/billing/credit-limits")
	>()),
	setCreditCaps: creditStorage.setCreditCaps,
	listCreditSubjectUsage: creditStorage.listCreditSubjectUsage,
}));
vi.mock(
	"@tedix/db/queries/billing/member-credit-top-ups",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/billing/member-credit-top-ups")
		>()),
		grantMemberCreditTopUp: creditStorage.grantMemberCreditTopUp,
	}),
);
vi.mock("@tedix/db/queries/billing/credit-usage-resets", () => ({
	resetCreditSubjectUsage: creditStorage.resetCreditSubjectUsage,
}));
vi.mock(
	"@tedix/db/queries/billing/organization-credit-usage-resets",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/billing/organization-credit-usage-resets")
		>()),
		resetOrganizationCreditUsage: creditStorage.resetOrganizationCreditUsage,
	}),
);
vi.mock("@tedix/db/queries/billing/credit-top-ups", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/billing/credit-top-ups")
	>()),
	setAccountCredits: creditStorage.setAccountCredits,
	setPayAsYouGo: creditStorage.setPayAsYouGo,
}));

const usageResetStorage = vi.hoisted(() => ({
	insertUsageResetGrant: vi.fn(),
	listUsageResetGrants: vi.fn(),
}));
vi.mock(
	"@tedix/db/queries/billing/usage-reset-grants",
	() => usageResetStorage,
);
const rateStorage = vi.hoisted(() => ({ list: vi.fn(), publish: vi.fn() }));
vi.mock("@tedix/db/queries/billing/provider-model-rates", () => ({
	listProviderModelRates: rateStorage.list,
	publishProviderModelRate: rateStorage.publish,
}));
const resolveEnvironment = vi.hoisted(() => vi.fn());
vi.mock("../../lib/stripe-environment", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/stripe-environment")>()),
	resolveStripeEnvironment: resolveEnvironment,
}));
const historicalMember = vi.hoisted(() => vi.fn());
const limitReports = vi.hoisted(() => vi.fn());
const liveMember = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/member-reads", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByUserId: liveMember,
}));
vi.mock(
	"@tedix/db/queries/work-items/dispatcher-health-reports",
	async (original) => ({
		...(await original<
			typeof import("@tedix/db/queries/work-items/dispatcher-health-reports")
		>()),
		listDispatcherHealthReports: limitReports,
	}),
);
vi.mock(
	"@tedix/db/queries/billing/historical-billing-readers",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/billing/historical-billing-readers")
		>()),
		getHistoricalBillingMember: historicalMember,
	}),
);
const rosterStorage = vi.hoisted(() => ({
	members: vi.fn(async () => [{ descopeUserId: "user-1" }]),
	tedis: vi.fn(async () => []),
}));
vi.mock("@tedix/db/queries/member-memberships", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/member-memberships")
	>()),
	getMembersByOrganization: rosterStorage.members,
}));
vi.mock("@tedix/db/queries/tedi-roster", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-roster")>()),
	getTedisByOrganization: rosterStorage.tedis,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: async () => null,
}));
import { billingContractRouter } from "./billing";
import { kernelRuntimeContractRouter } from "./kernel-runtime";
import { osComputeContractRouter } from "./os-compute";
import { tediUsageContractRouter } from "./tedi-usage";

const organizationId = "5eed0026-0000-4000-8000-000000000026";
const tediId = "d3b0f0a2-51f6-4a7e-9a36-2a8f1f0b1f11";
function context(scopes: string[], human = false): BaseContext {
	return {
		authType: human ? "user" : "apikey",
		organizationId,
		userRole: scopes.length === 0 ? "viewer" : "owner",
		db: {},
		env: {
			ENVIRONMENT: "test",
			OS_URL: "https://os.tedix.test",
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
			DB: {},
		},
		headers: new Headers(),
		url: new URL("https://api.tedix.test/rpc/billing"),
		...(human
			? { user: { sub: "owner", permissions: scopes, roles: [] } }
			: { apiKey: { id: "key", name: "tenant", organizationId, scopes } }),
	} as BaseContext;
}
/** A human whose OAuth token carries platform:admin. */
function platformHuman(permissions: string[] = []): BaseContext {
	const ctx = context(permissions, true);
	ctx.user = {
		sub: "platform-human",
		scopes: ["platform:admin"],
		permissions,
		roles: [],
	};
	return ctx;
}
/** A tedi carrying every scope, so only its principal type can refuse it. */
function tedi(): BaseContext {
	const scopes = [
		"*",
		"platform:admin",
		"billing:read",
		"billing:write",
		"billing:manage",
	];
	return {
		...context(scopes),
		authType: "tedi",
		user: { sub: "tedi-principal", scopes, permissions: [], roles: [] },
		tediScopes: scopes,
		tediId,
	} as BaseContext;
}
/** The same tedi as the MCP gateway forwards it: a service call with its id. */
function gatewayTedi(): BaseContext {
	return {
		...tedi(),
		authType: "service-binding",
		user: undefined,
		serviceBindingAuthorization: {
			source: "mcp-tool",
			toolId: "billing__get_usage_limits",
		},
	} as BaseContext;
}
function client(ctx: BaseContext) {
	return createRouterClient(billingContractRouter, { context: ctx });
}
/** Calls a procedure over HTTP so error mapping and redaction are visible. */
async function rpc(procedure: string, input: unknown, ctx: BaseContext) {
	const result = await new RPCHandler(billingContractRouter).handle(
		new Request(`https://api.tedix.test/rpc/${procedure}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ json: input }),
		}),
		{ prefix: "/rpc", context: ctx },
	);
	return {
		status: result.response?.status,
		body: await result.response!.text(),
	};
}
type Engine = Awaited<ReturnType<typeof migratedCoreFixture>>["engine"];
/** A platform admin on migrated Postgres; `beforeQuery` runs before each query is sent. */
async function postgresAdmin(
	beforeQuery?: (query: string, engine: Engine) => void,
) {
	const core = await migratedCoreFixture((query) =>
		beforeQuery?.(query, core.engine),
	);
	const ctx = context(["platform:admin"]);
	ctx.db = core.db;
	return { ctx, core };
}
function billingAccountRow(periodStart: string, periodEnd: string) {
	return `
		INSERT INTO billing_accounts (
			organization_id, plan_version_id, status, billing_mode, period_start,
			period_end, entitlement_version, created_at, updated_at
		) VALUES (
			'${organizationId}', 'plan-1', 'active', 'internal',
			'${periodStart}', '${periodEnd}', 7,
			'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
		);
	`;
}

const rate = {
	provider: "workers-ai",
	modelId: "native/model",
	deploymentScope: "account/region/deployment",
	effectiveFrom: "2099-01-01T00:00:00.000Z",
	inputMicrousdPerMillion: 0,
	outputMicrousdPerMillion: 1,
	cacheReadMicrousdPerMillion: 0,
	cacheWriteMicrousdPerMillion: 0,
	currency: "USD" as const,
	evidenceUri: "https://evidence.test/artifact",
	evidenceDigest: "a".repeat(64),
	verifiedAt: "2026-09-20T00:00:00.000Z",
	changeReason: "reviewed evidence",
	supersedesRateVersionId: null,
};
const internalPlan = {
	organizationId,
	planKey: "enterprise" as const,
	idempotencyKey: "internal-plan-test",
	reason: "Owner authorized complimentary plan",
};
const accountCredits = {
	organizationId,
	includedCreditsOverride: 1_000_000,
	reason: "contracted volume",
};
const resetExpiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();

beforeEach(() => {
	vi.resetAllMocks();
	const db = vi.spyOn(scope, "coreDb").mockReturnValue({} as BaseContext["db"]);
	return () => db.mockRestore();
});

/** Every procedure that mints spending power or reads platform-wide data. */
const platformOnly: Array<[string, (c: ReturnType<typeof client>) => unknown]> =
	[
		["setAccountCredits", (c) => c.setAccountCredits(accountCredits)],
		[
			"grantTopUpCredits",
			(c) =>
				c.grantTopUpCredits({
					organizationId,
					credits: 1,
					idempotencyKey: "denied-top-up",
					reason: "must not mint credits",
				}),
		],
		[
			"correctBillingPeriod",
			(c) =>
				c.correctBillingPeriod({
					organizationId,
					reason: "wrong window",
					periodStart: "2026-08-29T00:00:00.000Z",
					periodEnd: "2026-09-29T00:00:00.000Z",
				}),
		],
		["assignInternalPlan", (c) => c.assignInternalPlan(internalPlan)],
		[
			"endInternalPlan",
			(c) =>
				c.endInternalPlan({
					organizationId,
					assignmentKey: internalPlan.idempotencyKey,
					reason: "must not end a plan",
				}),
		],
		[
			"grantUsageReset",
			(c) => c.grantUsageReset({ expiresAt: resetExpiresAt }),
		],
		["listProviderModelRates", (c) => c.listProviderModelRates({})],
		["publishProviderModelRate", (c) => c.publishProviderModelRate(rate)],
		["getCloudflareCosts", (c) => c.getCloudflareCosts({ day: "2026-11-21" })],
		[
			"getPlatformCostMargin",
			(c) => c.getPlatformCostMargin({ from: "2026-11-01", to: "2026-11-30" }),
		],
	];
function expectPlatformStorageUntouched() {
	expect(creditStorage.setAccountCredits).not.toHaveBeenCalled();
	expect(internalPlanStorage).not.toHaveBeenCalled();
	expect(internalPlanEnd).not.toHaveBeenCalled();
	expect(usageResetStorage.insertUsageResetGrant).not.toHaveBeenCalled();
	expect(rateStorage.list).not.toHaveBeenCalled();
	expect(rateStorage.publish).not.toHaveBeenCalled();
	expect(cloudflareCosts).not.toHaveBeenCalled();
	expect(platformCostMargin).not.toHaveBeenCalled();
}

describe("platform-only billing procedures", () => {
	for (const human of [false, true])
		for (const userRole of ["admin", "owner"])
			it(`refuse an organization ${userRole} with full billing scopes (human=${human})`, async () => {
				const c = client({
					...context(
						["billing:read", "billing:write", "billing:manage"],
						human,
					),
					userRole,
				});
				for (const [name, call] of platformOnly)
					await expect(call(c), name).rejects.toMatchObject({
						code: "FORBIDDEN",
					});
				expectPlatformStorageUntouched();
			});
});

/**
 * A tedi could not write its own `budgets` field, but `isPlatformPrincipal`
 * answered true for a tedi token carrying `platform:admin`, and granted
 * capacity raises the same ceiling. Billing authority is therefore closed on
 * the principal TYPE, which a tedi cannot vary, not on scopes it might hold.
 */
describe("tedi principals never hold billing authority", () => {
	const ownerWrites: Array<
		[string, (c: ReturnType<typeof client>) => unknown]
	> = [
		[
			"setCreditCaps",
			(c) =>
				c.setCreditCaps({
					tediCaps: [{ tediId, monthlyCapCredits: 1_000_000 }],
				}),
		],
		[
			"topUpMember",
			(c) =>
				c.topUpMember({
					userId: "user-1",
					credits: 1_000,
					idempotencyKey: "tedi-top-up",
				}),
		],
		[
			"setPayAsYouGo",
			(c) => c.setPayAsYouGo({ enabled: true, monthlyCapMicros: 1 }),
		],
		[
			"setServiceCreditControls",
			(c) =>
				c.setServiceCreditControls({
					serviceKey: "seo",
					enabled: true,
					monthlyCreditLimit: 1_000_000,
				}),
		],
		["useUsageReset", (c) => c.useUsageReset({})],
		[
			"createPortal",
			(c) => c.createPortal({ returnUrl: "https://os.tedix.test/billing" }),
		],
		["createCheckout", (c) => c.createCheckout({ tier: "growth" })],
	];
	it.each([...platformOnly, ...ownerWrites])(
		"refuses %s despite wildcard and platform scopes",
		async (_, call) => {
			for (const caller of [tedi(), gatewayTedi()])
				await expect(call(client(caller))).rejects.toMatchObject({
					code: "FORBIDDEN",
					message: expect.stringMatching(/\btedi\b/),
				});
			expectPlatformStorageUntouched();
			expect(creditStorage.setCreditCaps).not.toHaveBeenCalled();
			expect(creditStorage.grantMemberCreditTopUp).not.toHaveBeenCalled();
			expect(creditStorage.setPayAsYouGo).not.toHaveBeenCalled();
			expect(
				creditStorage.setBillingServiceCreditControls,
			).not.toHaveBeenCalled();
			expect(creditStorage.resetOrganizationCreditUsage).not.toHaveBeenCalled();
			expect(creditStorage.getCreditPoolSnapshot).not.toHaveBeenCalled();
			expect(resolveEnvironment).not.toHaveBeenCalled();
		},
	);
});

describe("billing figures never go to an answer other people can read", () => {
	const reads: Array<[string, (c: ReturnType<typeof client>) => unknown]> = [
		["getOverview", (c) => c.getOverview()],
		["getDailyUsage", (c) => c.getDailyUsage({ window: "month" })],
		["getAgentUsage", (c) => c.getAgentUsage({ period: "7d" })],
		["getCloudflareUsage", (c) => c.getCloudflareUsage({ period: "7d" })],
		["getUsageLimits", (c) => c.getUsageLimits()],
		["listUsageResets", (c) => c.listUsageResets()],
		["listInvoices", (c) => c.listInvoices({})],
		["getPaymentDetails", (c) => c.getPaymentDetails()],
		["listTopUpPurchases", (c) => c.listTopUpPurchases()],
		["getMyCredits", (c) => c.getMyCredits()],
		["getTediCredits", (c) => c.getTediCredits({ tediId })],
	];
	/** Figures served outside the billing router. */
	const otherReads: Array<[string, (context: BaseContext) => unknown]> = [
		[
			"tediUsage.getTediUsage",
			(context) =>
				createRouterClient(tediUsageContractRouter, { context }).getTediUsage({
					tediId,
				}),
		],
		[
			"tediUsage.getCallCosts",
			(context) =>
				createRouterClient(tediUsageContractRouter, { context }).getCallCosts({
					tediId,
				}),
		],
		[
			"osCompute.posture",
			(context) =>
				createRouterClient(osComputeContractRouter, { context }).posture({}),
		],
		[
			"kernelRuntime.readConversationCharges",
			(context) =>
				createRouterClient(kernelRuntimeContractRouter, {
					context,
				}).readConversationCharges({ conversationId: "home-1" }),
		],
	];
	const scopes = ["*", "billing:read", "billing:write"];
	it("reads the current plan for a human, and denies the next request after revocation", async () => {
		// The request keeps saying "owner"; only the stored member changes.
		const ctx = context(["billing:read"], true);
		const owner = { role: "owner", status: "active", kind: "human" };
		liveMember.mockResolvedValue(owner);
		limitReports.mockResolvedValue([
			{
				duty: {
					planUsage: {
						codex: {
							observedAt: Date.now(),
							windows: [{ name: "Synthetic window", usedPercent: 37 }],
						},
					},
				},
			},
		]);
		const current = await client(ctx).getUsageLimits();
		expect(current.plans.flatMap((p) => p.windows)).toContainEqual(
			expect.objectContaining({ usedPercent: 37 }),
		);
		for (const changed of [
			{ ...owner, role: "viewer" },
			{ ...owner, status: "suspended" },
			{ ...owner, kind: "agent" },
			undefined,
		]) {
			liveMember.mockResolvedValue(changed);
			await expect(client(ctx).getUsageLimits()).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
		expect(limitReports).toHaveBeenCalledTimes(1);
	});
	const callers: Array<[string, () => BaseContext]> = [
		[
			"a hosted agent with owner permissions",
			() => ({
				...context(scopes, true),
				ownerHostSessionId: "synthetic-session",
			}),
		],
		["a tedi's own credential", tedi],
		["a tedi through the gateway", gatewayTedi],
		[
			"a workspace chat turn an owner sent",
			() => ({ ...context(scopes, true), workspaceAgentTurnId: "turn-1" }),
		],
	];
	const all = [
		...reads.map(
			([name, read]) =>
				[name, (ctx: BaseContext) => read(client(ctx))] as const,
		),
		...otherReads,
	];
	it("needs billing:read from a connected agent, not just agent or app reads", async () => {
		const narrow = context(["tedis:read", "apps:read", "os:read"]);
		for (const [name, read] of all)
			await expect(read(narrow), name).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
	});
	for (const [caller, ctx] of callers)
		it.each(all)(`refuses %s to ${caller}`, async (_, read) => {
			await expect(read(ctx())).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining("/usage"),
				data: { reason: "billing_figures_private" },
			});
			expect(creditStorage.getCreditPoolSnapshot).not.toHaveBeenCalled();
			expect(usageResetStorage.listUsageResetGrants).not.toHaveBeenCalled();
			expect(resolveEnvironment).not.toHaveBeenCalled();
		});
});

describe("tedix usage in a person's own terminal", () => {
	const terminal = (extra: Partial<BaseContext> = {}): BaseContext => {
		const ctx = context(["billing:read"], true);
		return {
			...ctx,
			serviceBindingPrincipal: "mcp-edge",
			user: { ...ctx.user!, azp: TEDIX_CLI_OAUTH_CLIENT_ID },
			headers: new Headers({
				"X-Tedix-Mcp-Tool-Id": "billing__get_agent_usage",
				[PERSON_TERMINAL_HEADER]: "1",
			}),
			...extra,
		};
	};
	beforeEach(() => {
		creditStorage.getCreditPoolSnapshot.mockImplementation(() => {
			throw new Error("authorized read reached storage");
		});
	});
	it("reads usage for a person with billing access", async () => {
		await expect(client(terminal()).getOverview()).rejects.toThrow(
			"authorized read reached storage",
		);
	});
	it.each<[string, () => BaseContext]>([
		[
			"no terminal header",
			() =>
				terminal({
					headers: new Headers({ "X-Tedix-Mcp-Tool-Id": "billing__usage" }),
				}),
		],
		[
			"another app's sign-in",
			() =>
				terminal({ user: { ...terminal().user!, azp: "someone-elses-app" } }),
		],
		[
			"a request that skipped the gateway",
			() => terminal({ serviceBindingPrincipal: undefined }),
		],
		["an agent session", () => terminal({ ownerHostSessionId: "session-1" })],
		["a chat turn", () => terminal({ workspaceAgentTurnId: "turn-1" })],
		[
			"a member without billing access",
			() =>
				terminal({
					userRole: "member",
					user: { ...terminal().user!, permissions: [] },
				}),
		],
	])("refuses %s", async (_, ctx) => {
		await expect(client(ctx()).getOverview()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});

describe("own-organization billing authorization", () => {
	beforeEach(() => {
		creditStorage.getCreditPoolSnapshot.mockImplementation(() => {
			throw new Error("authorized read reached storage");
		});
	});
	for (const human of [false, true]) {
		it(`rejects missing billing read authority (human=${human})`, async () => {
			await expect(
				client(context([], human)).getOverview(),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(creditStorage.getCreditPoolSnapshot).not.toHaveBeenCalled();
		});
		it(`admits own-org reads without platform admin (human=${human})`, async () => {
			const ctx = context(["billing:read"], human);
			await expect(client(ctx).getOverview()).rejects.toThrow(
				"authorized read reached storage",
			);
			expect(creditStorage.getCreditPoolSnapshot).toHaveBeenCalledWith(
				ctx.db,
				expect.objectContaining({ organizationId }),
			);
		});
	}
	it("lets a member without billing read see only their own cap", async () => {
		const snapshot = {
			status: "trial",
			periodStart: "2026-12-01T00:00:00.000Z",
			periodEnd: "2027-01-01T00:00:00.000Z",
			memberCap: 500,
			memberUsedCredits: 120,
			tediCap: null,
			tediUsedCredits: 0,
			remainingIncludedCredits: 0,
			topUpCredits: 3,
			usedCredits: 98_765,
			breakdown: { ai: 98_765, toolRuns: 0, services: 0 },
			payAsYouGo: {
				allowed: false,
				enabled: false,
				monthlyCapMicros: null,
				spentMicros: 0,
			},
		};
		creditStorage.getCreditPoolSnapshot.mockResolvedValue(snapshot);
		const wallet = vi.fn(async () => ({
			aiCredits: 0,
			toolRunCredits: 0,
			setAsideCredits: 0,
			replyCredits: null,
		}));
		creditStorage.getOrganizationRunnerPolicy.mockResolvedValue(undefined);
		const ctx = context(["os:read"], true);
		ctx.env = { ...ctx.env, MCP_SERVICE: { wallet } } as never;
		// Only warning flags for the organization, never its figures.
		await expect(client(ctx).getMyCredits()).resolves.toEqual({
			organizationTooLow: true,
			organizationCreditsExhausted: false,
			accountStatus: "trial",
			periodStart: "2026-12-01T00:00:00.000Z",
			periodEnd: "2027-01-01T00:00:00.000Z",
			usedCredits: 120,
			capCredits: 500,
			remainingCredits: 380,
		});
		expect(creditStorage.getCreditPoolSnapshot).toHaveBeenCalledWith(
			ctx.db,
			expect.objectContaining({ organizationId, subject: { userId: "owner" } }),
		);
		creditStorage.getCreditPoolSnapshot.mockResolvedValue({
			...snapshot,
			topUpCredits: 0,
		});
		await expect(client(ctx).getMyCredits()).resolves.toMatchObject({
			organizationTooLow: true,
			organizationCreditsExhausted: true,
		});
		creditStorage.getCreditPoolSnapshot.mockResolvedValueOnce({
			...snapshot,
			status: "active",
			topUpCredits: 0,
			payAsYouGo: {
				allowed: true,
				enabled: true,
				monthlyCapMicros: 1_000_000,
				spentMicros: 0,
			},
		});
		await expect(client(ctx).getMyCredits()).resolves.toMatchObject({
			organizationTooLow: false,
			organizationCreditsExhausted: false,
		});
		creditStorage.getOrganizationRunnerPolicy.mockResolvedValue({
			providers: { own: { kind: "api_key", enabled: true } },
		});
		await expect(client(ctx).getMyCredits()).resolves.toMatchObject({
			organizationTooLow: false,
			organizationCreditsExhausted: false,
		});
		await expect(
			client(context(["billing:read"])).getMyCredits(),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("keeps payment details, invoices and pack purchases off the billing-read grant", async () => {
		for (const human of [false, true]) {
			const c = client({
				...context(["billing:read"], human),
				userRole: "admin",
			});
			await expect(c.getPaymentDetails()).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(c.listInvoices({})).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(c.listTopUpPurchases()).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
		expect(resolveEnvironment).not.toHaveBeenCalled();
	});
});

describe("checkout and customer portal authority", () => {
	beforeEach(() => {
		resolveEnvironment.mockImplementation(() => {
			throw new Error("authorized call reached Stripe");
		});
	});
	for (const [who, ctx] of [
		["a member without billing authority", context([], true)],
		["an API key without billing:write", context(["billing:read"])],
	] as const) {
		it(`refuses ${who}`, async () => {
			const c = client(ctx);
			await expect(
				c.createPortal({ returnUrl: "https://os.tedix.test/billing" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(c.createCheckout({ tier: "growth" })).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			expect(resolveEnvironment).not.toHaveBeenCalled();
		});
	}
	it("admits an owner with billing:manage", async () => {
		await expect(
			client(context(["billing:read", "billing:manage"], true)).createPortal({
				returnUrl: "https://os.tedix.test/billing",
			}),
		).rejects.toThrow("authorized call reached Stripe");
	});
});

describe("included credit override", () => {
	it("accepts platform OAuth scope on a human JWT and records the actor", async () => {
		creditStorage.setAccountCredits.mockResolvedValue({
			entitlementVersion: 2,
			previous: null,
		});
		creditStorage.getCreditPoolSnapshot.mockResolvedValue({
			includedCredits: 1_000_000,
			includedCreditsOverride: 1_000_000,
		});
		await expect(
			client(platformHuman()).setAccountCredits(accountCredits),
		).resolves.toEqual({
			organizationId,
			includedCredits: 1_000_000,
			includedCreditsOverride: 1_000_000,
			entitlementVersion: 2,
		});
		expect(creditStorage.setAccountCredits).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				...accountCredits,
				actor: { id: "platform-human", type: "user" },
			}),
		);
	});
	it("returns CONFLICT only for a known conflict and hides storage failures", async () => {
		const ctx = context(["platform:admin"]);
		creditStorage.setAccountCredits.mockRejectedValueOnce(
			new BillingConflictError("Billing entitlement changed concurrently"),
		);
		await expect(
			client(ctx).setAccountCredits(accountCredits),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Billing entitlement changed concurrently",
		});
		creditStorage.setAccountCredits.mockRejectedValueOnce(
			new Error("D1_ERROR: database unavailable"),
		);
		const result = await rpc("setAccountCredits", accountCredits, ctx);
		expect(result.status).toBe(500);
		expect(result.body).toContain("INTERNAL_SERVER_ERROR");
		expect(result.body).not.toContain("D1_ERROR");
	});
});

describe("billing period correction errors", () => {
	const window = {
		periodStart: "2026-08-29T00:00:00.000Z",
		periodEnd: "2027-08-29T00:00:00.000Z",
	};
	it.each([
		[
			"an end at its start",
			{},
			{ periodStart: window.periodStart, periodEnd: window.periodStart },
			400,
			"BAD_REQUEST",
		],
		[
			"an earlier start",
			{},
			{
				periodStart: "2026-07-01T00:00:00.000Z",
				periodEnd: "2026-08-01T00:00:00.000Z",
			},
			400,
			"BAD_REQUEST",
		],
		[
			"no billing account",
			{ account: false },
			{
				periodStart: window.periodStart,
				periodEnd: "2026-09-29T00:00:00.000Z",
			},
			404,
			"NOT_FOUND",
		],
		[
			"a concurrent version bump",
			{ bumpBeforeUpdate: true },
			{
				periodStart: window.periodStart,
				periodEnd: "2026-09-29T00:00:00.000Z",
			},
			409,
			"CONFLICT",
		],
	])(
		"maps %s without a 500",
		async (
			_,
			options: { account?: boolean; bumpBeforeUpdate?: boolean },
			input,
			status,
			code,
		) => {
			const { ctx, core } = await postgresAdmin((query, engine) => {
				// Another writer bumps the version between this read and its write.
				// The session sends queries in call order, so this lands first.
				if (
					options.bumpBeforeUpdate &&
					/^update "billing_accounts"/i.test(query)
				)
					void engine.exec(
						"UPDATE billing_accounts SET entitlement_version = entitlement_version + 1",
					);
			});
			if (options.account !== false)
				await seedUnchecked(
					core.engine,
					billingAccountRow(window.periodStart, window.periodEnd),
				);
			const result = await rpc(
				"correctBillingPeriod",
				{ organizationId, reason: "wrong window", ...input },
				ctx,
			);
			expect(result.status).toBe(status);
			expect(result.body).toContain(code);
		},
	);
});

describe("operator top-up grant errors", () => {
	async function grant(seed: string) {
		const { ctx, core } = await postgresAdmin();
		if (seed) await seedUnchecked(core.engine, seed);
		return rpc(
			"grantTopUpCredits",
			{
				organizationId,
				credits: 10,
				idempotencyKey: "reused-key",
				reason: "goodwill",
			},
			ctx,
		);
	}
	it("returns NOT_FOUND when the organization has no billing account", async () => {
		const result = await grant("");
		expect(result.status).toBe(404);
		expect(result.body).toContain("Billing account is not configured");
	});
	it("returns CONFLICT when another organization holds the idempotency key", async () => {
		const result = await grant(`
			${billingAccountRow("2026-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z")}
			INSERT INTO billing_credit_top_ups (
				id, organization_id, credits, consumed_credits, source_type,
				idempotency_key, expires_at, metadata, created_at, updated_at
			) VALUES (
				'foreign', 'other-org', 5, 0, 'operator_grant',
				'operator-top-up:${organizationId}:reused-key',
				'2027-01-01T00:00:00.000Z', '{}',
				'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
			);
		`);
		expect(result.status).toBe(409);
		expect(result.body).toContain("belongs to another organization");
	});
});

describe("usage resets", () => {
	const usageResetThroughMs = Date.parse("2026-12-15T00:00:00.001Z");
	beforeEach(() => {
		usageResetStorage.listUsageResetGrants.mockResolvedValue([]);
		creditStorage.resetOrganizationCreditUsage.mockResolvedValue(null);
		creditStorage.getCreditPoolSnapshot.mockResolvedValue({
			periodStart: "2026-12-01T00:00:00.000Z",
		});
	});
	function platformRoleHuman(): BaseContext {
		const ctx = context(["billing:manage"], true);
		ctx.user = {
			sub: "platform-human",
			permissions: ["billing:manage"],
			roles: ["platform-admin"],
		};
		return ctx;
	}
	it("refuses an organization-wide reset, even from a platform admin", async () => {
		await expect(
			client(platformHuman(["billing:manage"])).resetCreditUsage({
				subjectKind: "organization",
				reason: "limit hit",
			} as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(creditStorage.resetOrganizationCreditUsage).not.toHaveBeenCalled();
	});
	it("lets a platform admin grant a reset to another organization", async () => {
		const other = "7a11c0de-0000-4000-8000-000000000077";
		await client(platformRoleHuman()).grantUsageReset({
			organizationId: other,
			expiresAt: resetExpiresAt,
		});
		expect(
			usageResetStorage.insertUsageResetGrant,
		).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: other,
				grantedBy: "platform-human",
				expiresAt: resetExpiresAt,
			}),
		);
	});
	it("refuses an organization owner another organization's resets", async () => {
		await expect(
			client(context(["billing:read", "billing:manage"], true)).listUsageResets(
				{ organizationId: "7a11c0de-0000-4000-8000-000000000077" },
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(usageResetStorage.listUsageResetGrants).not.toHaveBeenCalled();
	});
	it("derives one grant id per organization and idempotency key", async () => {
		const c = client(platformRoleHuman());
		for (const idempotencyKey of ["grant-key-1", "grant-key-1", "grant-key-2"])
			await c.grantUsageReset({ expiresAt: resetExpiresAt, idempotencyKey });
		const ids = usageResetStorage.insertUsageResetGrant.mock.calls.map(
			([, grant]) => (grant as { id: string }).id,
		);
		expect(ids[0]).toBe(ids[1]);
		expect(ids[2]).not.toBe(ids[0]);
	});
	it("refuses use by a member", async () => {
		await expect(
			client({
				...context(["billing:manage"], true),
				userRole: "member",
			}).useUsageReset({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(creditStorage.resetOrganizationCreditUsage).not.toHaveBeenCalled();
	});
	it("lets an owner use a reset only through a grant claim", async () => {
		await expect(
			client(context(["billing:manage"], true)).useUsageReset({}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("No usage reset is available"),
		});
		expect(
			creditStorage.resetOrganizationCreditUsage,
		).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				organizationId,
				useGrant: true,
				actor: { id: "owner", type: "user" },
			}),
		);
	});
	it.each(["owner-host agent", "MCP tool"])(
		"confirms a reset to an %s without reading or returning updated credits",
		async (caller) => {
			const ctx = context(["billing:manage"], true);
			if (caller === "owner-host agent") {
				ctx.ownerHostSessionId = "synthetic-session";
			} else {
				ctx.headers.set("X-Tedix-Mcp-Tool-Id", "use_usage_reset");
			}
			creditStorage.resetOrganizationCreditUsage.mockResolvedValue({
				usageResetThroughMs,
			});
			const wallet = vi.fn(async () => ({ refreshed: true }));
			ctx.env.MCP_SERVICE = { wallet } as never;

			const result = await rpc("useUsageReset", {}, ctx);
			expect(result.status).toBe(200);
			expect(JSON.parse(result.body)).toEqual({
				json: {
					message:
						"Usage reset used. People with billing access can see the updated figures at /usage.",
				},
			});
			expect(creditStorage.resetOrganizationCreditUsage).toHaveBeenCalledOnce();
			expect(wallet).toHaveBeenCalledExactlyOnceWith(
				organizationId,
				"refresh",
				{
					capReset: {
						periodStart: "2026-12-01T00:00:00.000Z",
						throughMs: usageResetThroughMs,
					},
				},
			);
			expect(creditStorage.getCreditPoolSnapshot).toHaveBeenCalledOnce();
		},
	);
	it("returns resets and full credits to the OS without adding pre-reset pending usage", async () => {
		const { core } = await postgresAdmin();
		const ctx = context(["billing:manage"], true);
		ctx.db = core.db;
		const periodStart = "2026-12-01T00:00:00.000Z";
		creditStorage.resetOrganizationCreditUsage.mockResolvedValue({
			usageResetThroughMs,
		});
		creditStorage.getCreditPoolSnapshot.mockResolvedValue({
			periodStart,
			periodEnd: "2027-01-01T00:00:00.000Z",
			usageResetThroughMs,
			includedCredits: 500,
			usedCredits: 0,
			remainingIncludedCredits: 500,
			topUpCredits: 0,
			heldCredits: 0,
			breakdown: { ai: 0, toolRuns: 0, services: 0 },
			payAsYouGo: { enabled: false, monthlyCapMicros: null, spentMicros: 0 },
			defaultMemberCapCredits: null,
		});
		creditStorage.listCreditSubjectUsage.mockResolvedValue([]);
		rosterStorage.members.mockResolvedValue([]);
		rosterStorage.tedis.mockResolvedValue([]);
		const wallet = vi.fn(async (_org: string, route: string) =>
			route === "refresh"
				? { refreshed: true }
				: {
						aiCredits: 0,
						toolRunCredits: 0,
						setAsideCredits: 0,
						replyCredits: null,
					},
		);
		ctx.env.MCP_SERVICE = { wallet } as never;

		const result = await rpc("useUsageReset", {}, ctx);
		expect(result.status).toBe(200);
		expect(wallet).toHaveBeenCalledWith(organizationId, "pending-credits", {
			organizationId,
			periodStart,
			usageResetThroughMs,
		});
		expect(JSON.parse(result.body)).toMatchObject({
			json: {
				resets: { available: [], history: [] },
				credits: {
					includedCredits: 500,
					remainingIncludedCredits: 500,
					usedCredits: 0,
					meters: expect.any(Array),
					payAsYouGo: { enabled: false },
					tedis: [],
					members: [],
				},
			},
		});
	});
});

describe("pay-as-you-go and credit cap authority", () => {
	for (const ctx of [
		context(["billing:read"]),
		{ ...context(["billing:manage"], true), userRole: "member" },
	]) {
		it(`denies writes for ${ctx.authType}/${ctx.userRole}`, async () => {
			const c = client(ctx as BaseContext);
			await expect(
				c.setPayAsYouGo({ enabled: true, monthlyCapMicros: 1 }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				c.setCreditCaps({
					memberCaps: [{ userId: "user-1", monthlyCapCredits: 10 }],
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(creditStorage.setPayAsYouGo).not.toHaveBeenCalled();
			expect(creditStorage.setCreditCaps).not.toHaveBeenCalled();
		});
	}
	it("rejects a member cap for a user outside the organization", async () => {
		liveMember.mockImplementation(async (_db, _organizationId, userId) =>
			userId === "user-1"
				? { descopeUserId: "user-1", status: "active" }
				: undefined,
		);
		await expect(
			client(context(["billing:manage"], true)).setCreditCaps({
				memberCaps: [
					{ userId: "user-1", monthlyCapCredits: 10 },
					{ userId: "foreign-user", monthlyCapCredits: 10 },
				],
			}),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: expect.stringContaining("foreign-user"),
		});
		expect(creditStorage.setCreditCaps).not.toHaveBeenCalled();
	});
	it("manages and names a member older than the newest 100", async () => {
		const { ctx, core } = await postgresAdmin();
		ctx.apiKey!.scopes = ["billing:manage", "billing:write"];
		await seedCoreOrganizations(core.db, organizationId, "other-org");
		await seedUnchecked(
			core.engine,
			`INSERT INTO organization_members
				(id, organization_id, user_id, email, name, status, created_at)
			SELECT 'm-' || n, '${organizationId}', 'person-' || n,
				n || '@example.test', 'Person ' || n, 'active',
				CASE WHEN n = 0 THEN '2026-01-01' ELSE '2026-02-01' END
			FROM generate_series(0, 250) n
			UNION ALL VALUES
				('m-former', '${organizationId}', 'former', 'former@example.test',
					'Former', 'deactivated', '2026-03-01'),
				('m-foreign', 'other-org', 'foreign', 'foreign@example.test',
					'Foreign', 'active', '2026-03-01');`,
		);
		const reads = await vi.importActual<
			typeof import("@tedix/db/queries/member-reads")
		>("@tedix/db/queries/member-reads");
		const memberships = await vi.importActual<
			typeof import("@tedix/db/queries/member-memberships")
		>("@tedix/db/queries/member-memberships");
		liveMember.mockImplementation(reads.getMemberByUserId);
		rosterStorage.members.mockImplementation(
			memberships.getMembersByOrganization as never,
		);
		rosterStorage.tedis.mockResolvedValue([]);
		creditStorage.listCreditSubjectUsage.mockResolvedValue([]);
		creditStorage.resetCreditSubjectUsage.mockResolvedValue({ id: "reset-1" });
		creditStorage.getCreditPoolSnapshot.mockResolvedValue({
			periodStart: "2026-12-01T00:00:00.000Z",
			periodEnd: "2027-01-01T00:00:00.000Z",
			includedCredits: 0,
			usedCredits: 0,
			remainingIncludedCredits: 0,
			topUpCredits: 0,
			heldCredits: 0,
			breakdown: { ai: 0, toolRuns: 0, services: 0 },
			payAsYouGo: { enabled: false, monthlyCapMicros: null, spentMicros: 0 },
			defaultMemberCapCredits: null,
		});
		const wallet = vi.fn(async (_org: string, route: string) =>
			route === "refresh" ? { refreshed: true } : undefined,
		);
		ctx.env.MCP_SERVICE = { wallet } as never;
		const c = client(ctx);
		const manage = (userId: string) => [
			() => c.setCreditCaps({ memberCaps: [{ userId, monthlyCapCredits: 1 }] }),
			() =>
				c.topUpMember({
					userId,
					credits: 1,
					idempotencyKey: `extra-${userId}`,
				}),
			() => c.resetCreditUsage({ subjectKind: "member", subjectKey: userId }),
		];
		wallet.mockRejectedValueOnce(new Error("wallet unavailable"));
		await expect(manage("person-0")[0]!()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		expect(wallet).toHaveBeenCalledWith(organizationId, "refresh", {});
		for (const run of manage("person-0")) {
			const { members } = await run();
			expect(new Set(members.map((member) => member.name)).size).toBe(251);
			expect(members).toContainEqual(
				expect.objectContaining({ userId: "person-0", name: "Person 0" }),
			);
		}
		for (const run of [...manage("former"), ...manage("foreign")])
			await expect(run()).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(creditStorage.setCreditCaps).toHaveBeenCalledTimes(2);
		expect(creditStorage.grantMemberCreditTopUp).toHaveBeenCalledOnce();
		expect(creditStorage.resetCreditSubjectUsage).toHaveBeenCalledOnce();
	});
	it("rejects enabling pay-as-you-go without a cap before touching storage", async () => {
		await expect(
			client(context(["billing:manage"], true)).setPayAsYouGo({
				enabled: true,
				monthlyCapMicros: null,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(creditStorage.setPayAsYouGo).not.toHaveBeenCalled();
	});
});

it("drops the wallet's cached usage after a tedi's usage is reset", async () => {
	const ctx = context(["billing:manage"], true);
	const wallet = vi.fn(async () => ({ refreshed: true }));
	ctx.env.MCP_SERVICE = { wallet } as never;
	rosterStorage.tedis.mockResolvedValue([{ id: tediId }] as never);
	creditStorage.listCreditSubjectUsage.mockResolvedValue([]);
	creditStorage.resetCreditSubjectUsage.mockResolvedValue({ id: "reset-1" });
	creditStorage.getCreditPoolSnapshot
		.mockResolvedValueOnce({ periodStart: "2026-12-01T00:00:00.000Z" })
		.mockRejectedValueOnce(new Error("stop after the reset"));
	await expect(
		client(ctx).resetCreditUsage({ subjectKind: "tedi", subjectKey: tediId }),
	).rejects.toThrow();
	expect(creditStorage.resetCreditSubjectUsage).toHaveBeenCalledOnce();
	expect(wallet).toHaveBeenCalledExactlyOnceWith(organizationId, "refresh", {
		capReset: {
			periodStart: "2026-12-01T00:00:00.000Z",
			throughMs: expect.any(Number),
			subject: { kind: "tedi", id: tediId },
		},
	});
});

describe("provider model rate publication", () => {
	const platform = () => client(context(["platform:admin"]));
	it("records authenticated publisher and server timestamps for platform publication", async () => {
		rateStorage.publish.mockImplementation(async (_db, input) => input);
		const c = platform();
		const published = await c.publishProviderModelRate(rate);
		expect(published).toMatchObject({ ...rate, publishedBy: "key" });
		expect(published.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(Number.isFinite(Date.parse(published.publishedAt))).toBe(true);
		expect(rateStorage.publish).toHaveBeenCalledOnce();
		rateStorage.list.mockResolvedValue([published]);
		expect(await c.listProviderModelRates({ limit: 1 })).toEqual({
			rates: [published],
		});
	});
	it("surfaces a competing interval or stale correction as conflict", async () => {
		rateStorage.publish.mockResolvedValue(null);
		await expect(
			platform().publishProviderModelRate(rate),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
	it("rejects misspelled rate filters instead of returning an unfiltered page", async () => {
		await expect(
			platform().listProviderModelRates({
				providerTypo: "workers-ai",
			} as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(rateStorage.list).not.toHaveBeenCalled();
	});
	it.each(["", "   ", "\t\n"])(
		"rejects blank publication scope %j",
		async (deploymentScope) => {
			await expect(
				platform().publishProviderModelRate({ ...rate, deploymentScope }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(rateStorage.publish).not.toHaveBeenCalled();
		},
	);
	it.each([
		["disabled", "NOT_FOUND"],
		["unknown", "SERVICE_UNAVAILABLE"],
	])(
		"denies unavailable fleet mode %s before rate storage",
		async (mode, code) => {
			const ctx = context(["platform:admin"]);
			ctx.env.TEDIX_FLEET_AUTHORITY_MODE = mode;
			const c = client(ctx);
			await expect(c.listProviderModelRates({})).rejects.toMatchObject({
				code,
			});
			await expect(c.publishProviderModelRate(rate)).rejects.toMatchObject({
				code,
			});
			expect(rateStorage.list).not.toHaveBeenCalled();
			expect(rateStorage.publish).not.toHaveBeenCalled();
		},
	);
});

describe("historical records require actual human membership, never platform bypass", () => {
	const userId = "00000000-0000-4000-8000-000000000003";
	const historicalTedi = "00000000-0000-4000-8000-000000000002";
	const revoke = {
		kind: "revoke_fresh_execution" as const,
		tediId: historicalTedi,
		operationId: "revoke-permit",
		expectedRevision: 1,
		authorizationId: userId,
	};
	const humanOnly: Array<[string, (c: ReturnType<typeof client>) => unknown]> =
		[
			[
				"listHistoricalExposures",
				(c) => c.listHistoricalExposures({ tediId: historicalTedi }),
			],
			[
				"revokeHistoricalFreshExecution",
				(c) => c.revokeHistoricalFreshExecution(revoke),
			],
		];
	for (const authType of ["apikey", "tedi", "m2m", "service-binding"] as const)
		it(`rejects ${authType} even with platform/wildcard authority`, async () => {
			const c = client({
				...context(["*", "platform:admin", "billing:manage", "billing:write"]),
				authType,
			});
			for (const [name, call] of humanOnly)
				await expect(call(c), name).rejects.toMatchObject({
					code: "FORBIDDEN",
				});
			expect(historicalMember).not.toHaveBeenCalled();
		});
	for (const role of ["owner", "admin"])
		it(`admits an active ${role} human to the canonical custody check`, async () => {
			historicalMember.mockResolvedValue({
				organizationId,
				userId,
				descopeUserId: "owner",
				role,
				status: "active",
			});
			// An admin holds `billing:manage` only through a live member override;
			// a token claim alone cannot lift a live membership above its tier.
			const c = client({
				...context(["billing:manage"], true),
				userId,
				userPermissionOverrides: ["billing:manage"],
			});
			for (const [name, call] of humanOnly)
				await expect(call(c), name).rejects.toMatchObject({
					code: "CONFLICT",
				});
		});
	it("denies an invited member despite platform scopes", async () => {
		historicalMember.mockResolvedValue({
			organizationId,
			userId,
			descopeUserId: "owner",
			role: "admin",
			status: "invited",
		});
		await expect(
			client({
				...context(["platform:admin", "billing:manage"], true),
				userId,
			}).listHistoricalExposures({ tediId: historicalTedi }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("denies every historical procedure on a disabled fleet before membership", async () => {
		const ctx = { ...context(["billing:manage"], true), userId };
		ctx.env.TEDIX_FLEET_AUTHORITY_MODE = "disabled";
		const c = client(ctx);
		const id = "00000000-0000-4000-8000-000000000003",
			hash = "a".repeat(64);
		const requests = [
			...humanOnly.map(
				([, call]) =>
					() =>
						call(c),
			),
			() =>
				c.recordHistoricalFreshDecision({
					tediId: historicalTedi,
					operationId: "decision",
					objectId: hash,
					expectedRevision: 0,
					exposureSetHash: hash,
					permittedGeneration: 2,
					permittedClasses: ["AgentTediDO"],
					funding: {
						accountId: organizationId,
						entitlementVersion: 1,
						settlementMode: "managed",
						billingMode: "internal",
						status: "active",
						planVersionId: id,
						planVersion: 1,
						periodStart: "2026-10-01T00:00:00.000Z",
						periodEnd: "2026-11-01T00:00:00.000Z",
						stripeEnvironment: null,
					},
					expiresAt: "2026-10-20T00:00:00.000Z",
					acknowledgeUnboundedUnknownExposure: true,
				}),
			() =>
				c.revokeHistoricalFreshDecision({
					tediId: historicalTedi,
					operationId: "revoke",
					expectedRevision: 1,
					decisionId: id,
				}),
		];
		for (const request of requests)
			await expect(request()).rejects.toMatchObject({
				code: "NOT_FOUND",
				message: "Fleet authority is disabled for this installation",
			});
		expect(historicalMember).not.toHaveBeenCalled();
	});
});

describe("complimentary internal plan", () => {
	it("admits the platform operator and records its actor", async () => {
		const ctx = context(["platform:admin"]);
		internalPlanStorage.mockRejectedValueOnce(
			new BillingConflictError("Plan assignment key reused"),
		);
		await expect(
			client(ctx).assignInternalPlan(internalPlan),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Plan assignment key reused",
		});
		expect(internalPlanStorage).toHaveBeenCalledWith(
			ctx.db,
			internalPlan,
			{ id: "key", type: "apikey" },
			expect.any(String),
		);
	});
});

describe("Cloudflare account costs require platform authority", () => {
	it("reports tenant Vertex image usage without starting the account-wide Cloudflare read", async () => {
		using _runs = vi
			.spyOn(runnerUsage, "readRunnerUsage")
			.mockResolvedValue({ groups: [], unpriced: [], projects: [] });
		using _estimates = vi
			.spyOn(workCostVariance, "listWorkOverEstimate")
			.mockResolvedValue([]);
		using _outcomes = vi
			.spyOn(attemptOutcomes, "summarizeWorkAttemptOutcomes")
			.mockResolvedValue({ observedAt: "2026-10-08T12:00:00.000Z", rows: [] });
		using _reports = vi
			.spyOn(dispatcherHealth, "listDispatcherHealthReports")
			.mockResolvedValue([]);
		using _credits = vi
			.spyOn(billingDashboard, "listCreditUsageBuckets")
			.mockResolvedValue([]);
		using bedrock = vi
			.spyOn(callCosts, "getOrgCallCostProvenanceGroups")
			.mockResolvedValue([
				{
					provider: "aws-bedrock",
					costBasis: "governed_estimate",
					dataQuality: "ok",
					sessionType: "kernel",
					hasCost: 1,
					hasTokens: 1,
					rowCount: 2,
					totalTokens: 800,
					costUsd: 0.004,
				},
			]);
		creditStorage.getCreditPoolSnapshot.mockResolvedValue(null);
		const {
			ctx: { db },
		} = await postgresAdmin();
		await seedCoreOrganizations(db, organizationId, "other-org");
		const imageCall = {
			orgId: organizationId,
			source: "vertex-direct:workspace-image",
			model: "gemini-2.5-flash-image",
			usageKind: "image_generation",
			usageUnit: "images",
			usageQuantity: 1,
			snapshotAt: new Date(Date.now() - 60_000).toISOString(),
		};
		await insertCallCosts(db, [
			buildVertexCallCostRow({
				...imageCall,
				priced: { costUsd: 0.038737, rateVersionId: "vertex-list-test" },
			}),
			buildVertexCallCostRow(imageCall),
			buildVertexCallCostRow({ ...imageCall, success: false }),
			buildVertexCallCostRow({
				...imageCall,
				source: "vertex-direct:skill-media-bridge",
			}),
			buildVertexCallCostRow({ ...imageCall, orgId: "other-org" }),
			buildVertexCallCostRow({ ...imageCall, usageKind: "video_generation" }),
			buildVertexCallCostRow({
				...imageCall,
				snapshotAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
			}),
		]);
		const report = {
			rows: [],
			balance: null,
			recentDailyCostMicros: null,
			workersAi: null,
		};
		cloudflareUsageReport.mockResolvedValue(report);
		const tenant = client({ ...context(["billing:read"], true), db });
		const tenantUsage = await tenant.getAgentUsage({ period: "24h" });
		await expect(tenant.getCloudflareUsage({ period: "24h" })).resolves.toEqual(
			{ cloudflare: null },
		);
		expect(cloudflareUsageReport).not.toHaveBeenCalled();
		expect(bedrock).toHaveBeenCalledWith(
			expect.anything(),
			organizationId,
			tenantUsage.from,
			{ provider: "aws-bedrock", to: tenantUsage.to },
		);
		expect(tenantUsage.bedrock).toEqual({
			calls: 2,
			tokens: 800,
			estimatedCostUsd: 0.004,
			unpricedCalls: 0,
		});
		expect(tenantUsage.vertexImages).toEqual([
			{
				model: imageCall.model,
				source: "vertex-direct:skill-media-bridge",
				calls: 1,
				images: 1,
				estimatedCostUsd: null,
				unpricedCalls: 1,
			},
			{
				model: imageCall.model,
				source: imageCall.source,
				calls: 3,
				images: 2,
				estimatedCostUsd: 0.038737,
				unpricedCalls: 2,
			},
		]);
		expect(tenantUsage.credits).toEqual([]);
		expect(tenantUsage.groups).toEqual([]);

		const platform = client({ ...platformHuman(["billing:read"]), db });
		await expect(
			platform.getCloudflareUsage({ period: "7d" }),
		).resolves.toEqual({ cloudflare: report });
		expect(cloudflareUsageReport).toHaveBeenCalledTimes(1);

		// A stalled side read is dropped, not left to time out the MCP call.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			bedrock.mockReturnValueOnce(new Promise(() => {}));
			const stalled = platform.getAgentUsage({ period: "7d" });
			await vi.advanceTimersByTimeAsync(6_000);
			const usage = await stalled;
			expect(usage.bedrock).toBeUndefined();
			expect(usage.vertexImages).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});
	it("returns selected month through selected day for a platform operator", async () => {
		cloudflareCosts.mockResolvedValue([]);
		await expect(
			client(context(["platform:admin"])).getCloudflareCosts({
				day: "2026-11-21",
			}),
		).resolves.toEqual({ rows: [] });
		expect(cloudflareCosts).toHaveBeenCalledWith(
			expect.anything(),
			"2026-11-01",
			"2026-11-21",
		);
	});
});

describe("private cost and margin report", () => {
	it("admits a platform admin and rejects an unbounded reporting window", async () => {
		const window = { from: "2026-11-01", to: "2026-11-30" };
		platformCostMargin.mockResolvedValue({
			...window,
			products: [],
			meters: [],
			unattributed: [],
			fx: null,
		});
		const c = client(platformHuman());
		await expect(c.getPlatformCostMargin(window)).resolves.toMatchObject(
			window,
		);
		expect(platformCostMargin).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			window,
		);
		await expect(
			c.getPlatformCostMargin({ ...window, to: "2026-12-01" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(platformCostMargin).toHaveBeenCalledTimes(1);
	});
});
