import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import {
	billingAccounts,
	billingCreditTopUps,
	billingUsageReservations,
	organizations,
} from "@tedix/db/schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { RPCHandler } from "@orpc/server/fetch";
import { BillingConflictError } from "@tedix/db/queries/billing/credit-top-ups";
import * as billingDashboard from "@tedix/db/queries/billing/dashboard";
import * as callCosts from "@tedix/db/queries/tedi-usage-reports";
import * as attemptOutcomes from "@tedix/db/queries/work-items/attempt-outcomes";
import * as runnerUsage from "@tedix/db/queries/work-items/work-cost-queries";
import * as dispatcherHealth from "@tedix/db/queries/work-items/dispatcher-health";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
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
vi.mock("@tedix/db/queries/billing/internal-plan", () => ({
	assignInternalPlan: internalPlanStorage,
}));
const creditStorage = vi.hoisted(() => ({
	setAccountCredits: vi.fn(),
	setPayAsYouGo: vi.fn(),
	setCreditCaps: vi.fn(),
	grantMemberCreditTopUp: vi.fn(),
	setBillingServiceCreditControls: vi.fn(),
	resetOrganizationCreditUsage: vi.fn(),
	getCreditPoolSnapshot: vi.fn(),
}));
vi.mock(
	"@tedix/db/queries/billing-service-credits",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/billing-service-credits")
		>()),
		setBillingServiceCreditControls:
			creditStorage.setBillingServiceCreditControls,
	}),
);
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
	grantMemberCreditTopUp: creditStorage.grantMemberCreditTopUp,
	resetOrganizationCreditUsage: creditStorage.resetOrganizationCreditUsage,
}));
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
import { billingContractRouter } from "./billing";
import { requirePlatformBillingAuthority } from "./billing/shared";

const organizationId = "5eed0026-0000-4000-8000-000000000026";
function context(scopes: string[], human = false): BaseContext {
	return {
		authType: human ? "user" : "apikey",
		organizationId,
		userRole: scopes.length === 0 ? "viewer" : "owner",
		db: {},
		env: {
			ENVIRONMENT: "test",
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			DB: {},
		},
		headers: new Headers(),
		url: new URL("https://api.tedix.test/rpc/billing"),
		...(human
			? { user: { sub: "owner", permissions: scopes, roles: [] } }
			: { apiKey: { id: "key", name: "tenant", organizationId, scopes } }),
	} as BaseContext;
}

describe("own-organization billing authorization", () => {
	beforeEach(() => {
		resolveEnvironment.mockReset();
		creditStorage.getCreditPoolSnapshot.mockReset();
		creditStorage.getCreditPoolSnapshot.mockImplementation(() => {
			throw new Error("authorized read reached storage");
		});
	});
	for (const human of [false, true]) {
		it(`rejects missing billing read authority (human=${human})`, async () => {
			const client = createRouterClient(billingContractRouter, {
				context: context([], human),
			});
			await expect(client.getOverview()).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			expect(creditStorage.getCreditPoolSnapshot).not.toHaveBeenCalled();
		});
		it(`admits own-org reads without platform admin (human=${human})`, async () => {
			const ctx = context(["billing:read"], human);
			const client = createRouterClient(billingContractRouter, {
				context: ctx,
			});
			await expect(client.getOverview()).rejects.toThrow(
				"authorized read reached storage",
			);
			expect(creditStorage.getCreditPoolSnapshot).toHaveBeenCalledWith(
				ctx.db,
				expect.objectContaining({ organizationId }),
			);
		});
	}
	it("lets a member without billing read see only their own cap", async () => {
		creditStorage.getCreditPoolSnapshot.mockResolvedValue({
			periodStart: "2026-12-01T00:00:00.000Z",
			periodEnd: "2027-01-01T00:00:00.000Z",
			memberCap: 500,
			memberUsedCredits: 120,
			tediCap: null,
			tediUsedCredits: 0,
			availableCredits: 90_000,
		});
		const ctx = context(["os:read"], true);
		const client = createRouterClient(billingContractRouter, { context: ctx });
		await expect(client.getMyCredits()).resolves.toEqual({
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
		await expect(
			createRouterClient(billingContractRouter, {
				context: context(["billing:read"]),
			}).getMyCredits(),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("keeps payment details, invoices and pack purchases off the billing-read grant", async () => {
		for (const human of [false, true]) {
			const client = createRouterClient(billingContractRouter, {
				context: { ...context(["billing:read"], human), userRole: "admin" },
			});
			await expect(client.getPaymentDetails()).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(client.listInvoices({})).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(client.listTopUpPurchases()).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
		expect(resolveEnvironment).not.toHaveBeenCalled();
	});
	it("does not let a tenant owner mint credits", async () => {
		const client = createRouterClient(billingContractRouter, {
			context: context(["billing:read", "billing:manage"], true),
		});
		await expect(
			client.grantTopUpCredits({
				organizationId,
				credits: 1,
				idempotencyKey: "denied-top-up",
				reason: "must not mint credits",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(resolveEnvironment).not.toHaveBeenCalled();
	});
});

describe("checkout and customer portal authority", () => {
	beforeEach(() => {
		resolveEnvironment.mockReset();
		resolveEnvironment.mockImplementation(() => {
			throw new Error("authorized call reached Stripe");
		});
	});
	const tedi = {
		...context(["billing:read", "billing:write"]),
		authType: "tedi",
		apiKey: undefined,
		userRole: undefined,
		user: {
			sub: "tedi-principal",
			scopes: ["billing:read", "billing:write"],
			permissions: [],
			roles: [],
		},
		tediScopes: ["billing:read", "billing:write"],
		tediId: "d3b0f0a2-51f6-4a7e-9a36-2a8f1f0b1f11",
	} as BaseContext;
	const denied: Array<[string, BaseContext]> = [
		["a member without billing authority", context([], true)],
		["an API key without billing:write", context(["billing:read"])],
		["a tedi", tedi],
	];
	for (const [who, ctx] of denied) {
		it(`refuses ${who}`, async () => {
			const client = createRouterClient(billingContractRouter, {
				context: ctx,
			});
			await expect(
				client.createPortal({ returnUrl: "https://os.tedix.test/billing" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				client.createCheckout({ tier: "growth" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(resolveEnvironment).not.toHaveBeenCalled();
		});
	}
	it("admits an owner with billing:manage", async () => {
		const client = createRouterClient(billingContractRouter, {
			context: context(["billing:read", "billing:manage"], true),
		});
		await expect(
			client.createPortal({ returnUrl: "https://os.tedix.test/billing" }),
		).rejects.toThrow("authorized call reached Stripe");
	});
});

describe("included credit override authority", () => {
	const input = {
		organizationId,
		includedCreditsOverride: 1_000_000,
		reason: "contracted volume",
	};
	beforeEach(() => {
		creditStorage.setAccountCredits.mockReset();
		creditStorage.setAccountCredits.mockResolvedValue({
			entitlementVersion: 2,
			previous: null,
		});
		creditStorage.getCreditPoolSnapshot.mockReset();
		creditStorage.getCreditPoolSnapshot.mockResolvedValue({
			includedCredits: 1_000_000,
			includedCreditsOverride: 1_000_000,
		});
	});
	it("accepts platform OAuth scope on a human JWT and records the actor", async () => {
		const ctx = context([], true);
		ctx.user = {
			sub: "platform-human",
			scopes: ["platform:admin"],
			permissions: [],
			roles: [],
		};
		await expect(
			createRouterClient(billingContractRouter, {
				context: ctx,
			}).setAccountCredits(input),
		).resolves.toEqual({
			organizationId,
			includedCredits: 1_000_000,
			includedCreditsOverride: 1_000_000,
			entitlementVersion: 2,
		});
		expect(creditStorage.setAccountCredits).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				organizationId,
				includedCreditsOverride: 1_000_000,
				reason: "contracted volume",
				actor: { id: "platform-human", type: "user" },
			}),
		);
	});
	it("refuses tenant owners even when they manage their own billing", async () => {
		await expect(
			createRouterClient(billingContractRouter, {
				context: context(["billing:manage"], true),
			}).setAccountCredits(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(creditStorage.setAccountCredits).not.toHaveBeenCalled();
	});
	it("refuses a tedi even when its token carries platform authority", async () => {
		const ctx = {
			...context([]),
			authType: "tedi",
			apiKey: undefined,
			user: {
				sub: "tedi-principal",
				scopes: ["platform:admin"],
				permissions: [],
				roles: [],
			},
			tediScopes: ["platform:admin"],
			tediId: "d3b0f0a2-51f6-4a7e-9a36-2a8f1f0b1f11",
		} as BaseContext;
		await expect(
			createRouterClient(billingContractRouter, {
				context: ctx,
			}).setAccountCredits(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(creditStorage.setAccountCredits).not.toHaveBeenCalled();
	});
	it("returns CONFLICT only for a known conflict and hides storage failures", async () => {
		const ctx = context(["platform:admin"]);
		const client = createRouterClient(billingContractRouter, { context: ctx });
		creditStorage.setAccountCredits.mockRejectedValueOnce(
			new BillingConflictError("Billing entitlement changed concurrently"),
		);
		await expect(client.setAccountCredits(input)).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Billing entitlement changed concurrently",
		});
		creditStorage.setAccountCredits.mockRejectedValueOnce(
			new Error("D1_ERROR: database unavailable"),
		);
		const result = await new RPCHandler(billingContractRouter).handle(
			new Request("https://api.tedix.test/rpc/setAccountCredits", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ json: input }),
			}),
			{ prefix: "/rpc", context: ctx },
		);
		expect(result.response?.status).toBe(500);
		const body = await result.response!.text();
		expect(body).toContain("INTERNAL_SERVER_ERROR");
		expect(body).not.toContain("D1_ERROR");
	});
});

describe("billing period correction errors", () => {
	const window = {
		periodStart: "2026-08-29T00:00:00.000Z",
		periodEnd: "2027-08-29T00:00:00.000Z",
	};
	function admin(options: { account?: boolean; bumpBeforeUpdate?: boolean }) {
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec("PRAGMA foreign_keys = OFF;");
		sqlite.exec(
			schemaDdl(organizations, billingAccounts, billingUsageReservations),
		);
		if (options.account !== false)
			sqlite.exec(`
				INSERT INTO billing_accounts (
					organization_id, plan_version_id, status, billing_mode, period_start,
					period_end, entitlement_version, created_at, updated_at
				) VALUES (
					'${organizationId}', 'plan-1', 'active', 'internal',
					'${window.periodStart}', '${window.periodEnd}', 7,
					'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
				);
			`);
		const ctx = context(["platform:admin"]);
		ctx.db = createDbClient(
			createD1Facade({
				prepare(query) {
					// Another writer bumps the version between this read and its write.
					if (
						options.bumpBeforeUpdate &&
						/^update "billing_accounts"/i.test(query)
					)
						sqlite.exec(
							"UPDATE billing_accounts SET entitlement_version = entitlement_version + 1",
						);
					return sqlite.prepare(query);
				},
				exec: (query) => sqlite.exec(query),
			}),
		);
		return ctx;
	}
	async function correct(
		options: { account?: boolean; bumpBeforeUpdate?: boolean },
		input: { periodStart: string; periodEnd: string },
	) {
		const ctx = admin(options);
		const result = await new RPCHandler(billingContractRouter).handle(
			new Request("https://api.tedix.test/rpc/correctBillingPeriod", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					json: { organizationId, reason: "wrong window", ...input },
				}),
			}),
			{ prefix: "/rpc", context: ctx },
		);
		return {
			status: result.response?.status,
			body: await result.response!.text(),
		};
	}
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
	])("maps %s without a 500", async (_, options, input, status, code) => {
		const result = await correct(options, input);
		expect(result.status).toBe(status);
		expect(result.body).toContain(code);
	});
});

describe("operator top-up grant errors", () => {
	async function grant(seed: string) {
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec("PRAGMA foreign_keys = OFF;");
		sqlite.exec(schemaDdl(billingAccounts, billingCreditTopUps));
		sqlite.exec(seed);
		const ctx = context(["platform:admin"]);
		ctx.db = createDbClient(
			createD1Facade({
				prepare: (query) => sqlite.prepare(query),
				exec: (query) => sqlite.exec(query),
			}),
		);
		const result = await new RPCHandler(billingContractRouter).handle(
			new Request("https://api.tedix.test/rpc/grantTopUpCredits", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					json: {
						organizationId,
						credits: 10,
						idempotencyKey: "reused-key",
						reason: "goodwill",
					},
				}),
			}),
			{ prefix: "/rpc", context: ctx },
		);
		return {
			status: result.response?.status,
			body: await result.response!.text(),
		};
	}
	it("returns NOT_FOUND when the organization has no billing account", async () => {
		const result = await grant("");
		expect(result.status).toBe(404);
		expect(result.body).toContain("Billing account is not configured");
	});
	it("returns CONFLICT when another organization holds the idempotency key", async () => {
		const result = await grant(`
			INSERT INTO billing_accounts (
				organization_id, plan_version_id, status, billing_mode, period_start,
				period_end, entitlement_version, created_at, updated_at
			) VALUES (
				'${organizationId}', 'plan-1', 'active', 'internal',
				'2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 1,
				'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
			);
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

describe("organization usage reset authority", () => {
	it("refuses an organization-wide reset, even from a platform admin", async () => {
		creditStorage.resetOrganizationCreditUsage.mockReset();
		const ctx = context(["billing:manage"], true);
		ctx.user = {
			sub: "platform-human",
			scopes: ["platform:admin"],
			permissions: ["billing:manage"],
			roles: [],
		};
		await expect(
			createRouterClient(billingContractRouter, {
				context: ctx,
			}).resetCreditUsage({
				subjectKind: "organization",
				reason: "limit hit",
			} as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(creditStorage.resetOrganizationCreditUsage).not.toHaveBeenCalled();
	});
});

describe("usage reset grant authority", () => {
	const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
	beforeEach(() => {
		usageResetStorage.insertUsageResetGrant.mockReset();
		usageResetStorage.listUsageResetGrants.mockReset();
		usageResetStorage.listUsageResetGrants.mockResolvedValue([]);
		creditStorage.resetOrganizationCreditUsage.mockReset();
		creditStorage.resetOrganizationCreditUsage.mockResolvedValue(null);
		creditStorage.getCreditPoolSnapshot.mockReset();
		creditStorage.getCreditPoolSnapshot.mockResolvedValue({
			periodStart: "2026-12-01T00:00:00.000Z",
		});
	});
	it("refuses a grant from a tenant owner without platform admin", async () => {
		await expect(
			createRouterClient(billingContractRouter, {
				context: context(["billing:manage"], true),
			}).grantUsageReset({ expiresAt }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(usageResetStorage.insertUsageResetGrant).not.toHaveBeenCalled();
	});
	it("lets a platform admin grant a reset to another organization", async () => {
		const ctx = context(["billing:manage"], true);
		ctx.user = {
			sub: "platform-human",
			permissions: ["billing:manage"],
			roles: ["platform-admin"],
		};
		const other = "7a11c0de-0000-4000-8000-000000000077";
		await createRouterClient(billingContractRouter, {
			context: ctx,
		}).grantUsageReset({ organizationId: other, expiresAt });
		expect(
			usageResetStorage.insertUsageResetGrant,
		).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: other,
				grantedBy: "platform-human",
				expiresAt,
			}),
		);
	});
	it("derives one grant id per organization and idempotency key", async () => {
		const ctx = context(["billing:manage"], true);
		ctx.user = {
			sub: "platform-human",
			permissions: ["billing:manage"],
			roles: ["platform-admin"],
		};
		const client = createRouterClient(billingContractRouter, { context: ctx });
		for (const idempotencyKey of ["grant-key-1", "grant-key-1", "grant-key-2"])
			await client.grantUsageReset({ expiresAt, idempotencyKey });
		const ids = usageResetStorage.insertUsageResetGrant.mock.calls.map(
			([, grant]) => (grant as { id: string }).id,
		);
		expect(ids[0]).toBe(ids[1]);
		expect(ids[2]).not.toBe(ids[0]);
	});
	it("refuses use by a member or a tedi", async () => {
		const member = { ...context(["billing:manage"], true), userRole: "member" };
		const tedi = {
			...context(["billing:write"]),
			authType: "tedi",
			apiKey: undefined,
			user: { sub: "tedi-principal", permissions: [], roles: [] },
			tediScopes: ["billing:write"],
			tediId: "d3b0f0a2-51f6-4a7e-9a36-2a8f1f0b1f11",
		};
		for (const ctx of [member, tedi])
			await expect(
				createRouterClient(billingContractRouter, {
					context: ctx as BaseContext,
				}).useUsageReset({}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(creditStorage.resetOrganizationCreditUsage).not.toHaveBeenCalled();
	});
	it("lets an owner use a reset only through a grant claim", async () => {
		await expect(
			createRouterClient(billingContractRouter, {
				context: context(["billing:manage"], true),
			}).useUsageReset({}),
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
});

describe("pay-as-you-go and credit cap authority", () => {
	beforeEach(() => {
		creditStorage.setPayAsYouGo.mockReset();
		creditStorage.setCreditCaps.mockReset();
	});
	for (const ctx of [
		context(["billing:read"]),
		{ ...context(["billing:manage"], true), userRole: "member" },
	]) {
		it(`denies writes for ${ctx.authType}/${ctx.userRole}`, async () => {
			const client = createRouterClient(billingContractRouter, {
				context: ctx as BaseContext,
			});
			await expect(
				client.setPayAsYouGo({ enabled: true, monthlyCapMicros: 1 }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				client.setCreditCaps({
					memberCaps: [{ userId: "user-1", monthlyCapCredits: 10 }],
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(creditStorage.setPayAsYouGo).not.toHaveBeenCalled();
			expect(creditStorage.setCreditCaps).not.toHaveBeenCalled();
		});
	}
	it("refuses a tedi carrying platform:admin on all four budget writes", async () => {
		creditStorage.grantMemberCreditTopUp.mockReset();
		creditStorage.setBillingServiceCreditControls.mockReset();
		creditStorage.getCreditPoolSnapshot.mockReset();
		const ctx = {
			...context([]),
			authType: "tedi",
			apiKey: undefined,
			userRole: undefined,
			user: {
				sub: "tedi-principal",
				scopes: ["platform:admin", "billing:write"],
				permissions: [],
				roles: [],
			},
			tediScopes: ["platform:admin", "billing:write"],
			tediId: "d3b0f0a2-51f6-4a7e-9a36-2a8f1f0b1f11",
		} as BaseContext;
		const client = createRouterClient(billingContractRouter, { context: ctx });
		const denied = {
			code: "FORBIDDEN",
			message: expect.stringContaining("never held by a tedi principal"),
		};
		await expect(
			client.setCreditCaps({
				tediCaps: [
					{
						tediId: "d3b0f0a2-51f6-4a7e-9a36-2a8f1f0b1f11",
						monthlyCapCredits: 1_000_000,
					},
				],
			}),
		).rejects.toMatchObject(denied);
		await expect(
			client.topUpMember({
				userId: "user-1",
				credits: 1_000,
				idempotencyKey: "tedi-top-up",
			}),
		).rejects.toMatchObject(denied);
		await expect(
			client.setPayAsYouGo({ enabled: true, monthlyCapMicros: 1 }),
		).rejects.toMatchObject(denied);
		await expect(
			client.setServiceCreditControls({
				serviceKey: "seo",
				enabled: true,
				monthlyCreditLimit: 1_000_000,
			}),
		).rejects.toMatchObject(denied);
		expect(creditStorage.setCreditCaps).not.toHaveBeenCalled();
		expect(creditStorage.grantMemberCreditTopUp).not.toHaveBeenCalled();
		expect(creditStorage.setPayAsYouGo).not.toHaveBeenCalled();
		expect(
			creditStorage.setBillingServiceCreditControls,
		).not.toHaveBeenCalled();
		expect(creditStorage.getCreditPoolSnapshot).not.toHaveBeenCalled();
	});
	it("rejects enabling pay-as-you-go without a cap before touching storage", async () => {
		const client = createRouterClient(billingContractRouter, {
			context: context(["billing:manage"], true),
		});
		await expect(
			client.setPayAsYouGo({ enabled: true, monthlyCapMicros: null }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(creditStorage.setPayAsYouGo).not.toHaveBeenCalled();
	});
});

/**
 * A tedi could not write its own `budgets` field — that has been owner-held
 * since the capability-tier gate — but `isPlatformPrincipal` answered true for
 * a tedi token carrying `platform:admin`, and granted capacity is added to the
 * same ceiling by the enforcing SQL. That was a second door to raising your own
 * limit, so it is closed on the principal TYPE, which a tedi cannot vary, and
 * not on the scope, which it might be granted.
 */
describe("platform billing authority excludes tedi principals", () => {
	function tedi(tediScopes: string[]): BaseContext {
		return {
			authType: "tedi",
			organizationId,
			tediId: "d3b0f0a2-51f6-4a7e-9a36-2a8f1f0b1f11",
			tediScopes,
		} as unknown as BaseContext;
	}

	for (const scopes of [["platform:admin"], ["*"], []]) {
		it(`refuses a tedi carrying ${JSON.stringify(scopes)}`, () => {
			expect(() => requirePlatformBillingAuthority(tedi(scopes))).toThrow(
				/never held by a tedi principal/,
			);
		});
	}

	it("still admits an operator API key holding platform:admin", () => {
		expect(
			requirePlatformBillingAuthority({
				authType: "apikey",
				organizationId,
				apiKey: {
					id: "key",
					name: "platform",
					organizationId,
					scopes: ["platform:admin"],
				},
			} as unknown as BaseContext),
		).toBe("key");
	});

	it("still refuses an API key without platform authority", () => {
		expect(() =>
			requirePlatformBillingAuthority({
				authType: "apikey",
				organizationId,
				apiKey: {
					id: "key",
					name: "tenant",
					organizationId,
					scopes: ["billing:read"],
				},
			} as unknown as BaseContext),
		).toThrow(/Platform billing authority is required/);
	});
});

describe("provider model rate publication authority", () => {
	beforeEach(() => {
		rateStorage.list.mockReset();
		rateStorage.publish.mockReset();
	});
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
	for (const human of [false, true]) {
		it(`denies ordinary tenant list/publication (human=${human})`, async () => {
			const client = createRouterClient(billingContractRouter, {
				context: context(["billing:read", "billing:manage"], human),
			});
			await expect(client.listProviderModelRates({})).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(client.publishProviderModelRate(rate)).rejects.toMatchObject(
				{ code: "FORBIDDEN" },
			);
			expect(rateStorage.publish).not.toHaveBeenCalled();
			expect(rateStorage.list).not.toHaveBeenCalled();
		});
	}
	it("rejects tedi platform scopes for provider price publication", async () => {
		const ctx = {
			...context(["platform:admin"]),
			authType: "tedi",
			tediId: "d3b0f0a2-51f6-4a7e-9a36-2a8f1f0b1f11",
			tediScopes: ["platform:admin"],
		} as BaseContext;
		const client = createRouterClient(billingContractRouter, { context: ctx });
		await expect(client.publishProviderModelRate(rate)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(rateStorage.publish).not.toHaveBeenCalled();
		expect(rateStorage.list).not.toHaveBeenCalled();
	});
	it("records authenticated publisher and server timestamps for platform publication", async () => {
		rateStorage.publish.mockImplementation(async (_db, input) => input);
		const client = createRouterClient(billingContractRouter, {
			context: context(["platform:admin"]),
		});
		const published = await client.publishProviderModelRate(rate);
		expect(published).toMatchObject({ ...rate, publishedBy: "key" });
		expect(published.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(Number.isFinite(Date.parse(published.publishedAt))).toBe(true);
		expect(rateStorage.publish).toHaveBeenCalledOnce();
		rateStorage.list.mockResolvedValue([published]);
		expect(await client.listProviderModelRates({ limit: 1 })).toEqual({
			rates: [published],
		});
	});
	it("surfaces a competing interval or stale correction as conflict", async () => {
		rateStorage.publish.mockResolvedValue(null);
		const client = createRouterClient(billingContractRouter, {
			context: context(["platform:admin"]),
		});
		await expect(client.publishProviderModelRate(rate)).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});
	it("rejects misspelled rate filters instead of returning an unfiltered page", async () => {
		const client = createRouterClient(billingContractRouter, {
			context: context(["platform:admin"]),
		});
		await expect(
			client.listProviderModelRates({ providerTypo: "workers-ai" } as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(rateStorage.list).not.toHaveBeenCalled();
	});
	it.each(["", "   ", "\t\n"])(
		"rejects blank publication scope %j",
		async (deploymentScope) => {
			const client = createRouterClient(billingContractRouter, {
				context: context(["platform:admin"]),
			});
			await expect(
				client.publishProviderModelRate({ ...rate, deploymentScope }),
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
			const client = createRouterClient(billingContractRouter, {
				context: ctx,
			});
			await expect(client.listProviderModelRates({})).rejects.toMatchObject({
				code,
			});
			await expect(client.publishProviderModelRate(rate)).rejects.toMatchObject(
				{ code },
			);
			expect(rateStorage.list).not.toHaveBeenCalled();
			expect(rateStorage.publish).not.toHaveBeenCalled();
		},
	);
});

const historicalMember = vi.hoisted(() => vi.fn());
vi.mock(
	"@tedix/db/queries/billing/historical-exposure",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/billing/historical-exposure")
		>()),
		getHistoricalBillingMember: historicalMember,
	}),
);
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: async () => null,
}));
describe("historical records require actual human membership, never platform bypass", () => {
	const userId = "00000000-0000-4000-8000-000000000003";
	const audit = { tediId: "00000000-0000-4000-8000-000000000002" };
	for (const authType of [
		"apikey",
		"tedi",
		"m2m",
		"service-binding",
	] as const) {
		it(`rejects ${authType} even with platform/wildcard authority`, async () => {
			historicalMember.mockReset();
			const ctx = {
				...context(
					["platform:admin", "billing:write", "billing:manage", "*"],
					false,
				),
				authType,
			};
			const client = createRouterClient(billingContractRouter, {
				context: ctx,
			});
			await expect(client.listHistoricalExposures(audit)).rejects.toMatchObject(
				{ code: "FORBIDDEN" },
			);
			expect(historicalMember).not.toHaveBeenCalled();
		});
	}
	for (const role of ["owner", "admin"]) {
		it(`admits actual ${role} human to canonical custody check`, async () => {
			historicalMember.mockResolvedValue({
				organizationId,
				userId,
				descopeUserId: "owner",
				role,
				status: "active",
			});
			// An admin holds `billing:manage` only through a live member override;
			// a token claim alone cannot lift a live membership above its tier.
			const ctx = {
				...context(["billing:manage"], true),
				userId,
				userPermissionOverrides: ["billing:manage"],
			};
			const client = createRouterClient(billingContractRouter, {
				context: ctx,
			});
			await expect(client.listHistoricalExposures(audit)).rejects.toMatchObject(
				{
					code: "CONFLICT",
					message: "Canonical historical custody unavailable",
				},
			);
		});
	}
	for (const member of [
		null,
		{ role: "viewer", userId },
		{ role: "owner", userId: "foreign" },
		{ role: "admin", userId, status: "invited" },
	]) {
		it(`denies stale/foreign member ${JSON.stringify(member)}`, async () => {
			historicalMember.mockResolvedValue(member);
			const client = createRouterClient(billingContractRouter, {
				context: {
					...context(["platform:admin", "billing:manage"], true),
					userId,
				},
			});
			await expect(client.listHistoricalExposures(audit)).rejects.toMatchObject(
				{ code: "FORBIDDEN" },
			);
		});
	}
});

describe("historical billing records reject disabled commercial plane", () => {
	it("denies every historical procedure before human membership/storage or audit reads", async () => {
		historicalMember.mockReset();
		const ctx = context(["billing:manage"], true);
		ctx.userId = "00000000-0000-4000-8000-000000000003";
		ctx.env = { ...ctx.env, TEDIX_FLEET_AUTHORITY_MODE: "disabled" };
		const client = createRouterClient(billingContractRouter, { context: ctx });
		const tediId = "00000000-0000-4000-8000-000000000002",
			id = "00000000-0000-4000-8000-000000000003",
			hash = "a".repeat(64);
		const requests = [
			() => client.listHistoricalExposures({ tediId }),
			() =>
				client.recordHistoricalFreshDecision({
					tediId,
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
				client.revokeHistoricalFreshDecision({
					tediId,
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

describe("finite execution revocation human-only routing", () => {
	const userId = "00000000-0000-4000-8000-000000000003",
		tediId = "00000000-0000-4000-8000-000000000002";
	const revoke = {
		kind: "revoke_fresh_execution" as const,
		tediId,
		operationId: "revoke-permit",
		expectedRevision: 1,
		authorizationId: userId,
	};
	for (const authType of ["apikey", "tedi", "m2m", "service-binding"] as const)
		it(`rejects ${authType} despite wildcard/platform scopes`, async () => {
			historicalMember.mockReset();
			const ctx = {
				...context(["*", "platform:admin", "billing:manage", "billing:write"]),
				authType,
			};
			const client = createRouterClient(billingContractRouter, {
				context: ctx,
			});
			await expect(
				client.revokeHistoricalFreshExecution(revoke),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(historicalMember).not.toHaveBeenCalled();
		});
	for (const role of ["owner", "admin"])
		it(`verified active ${role} reaches real current custody check, not a machine bypass`, async () => {
			historicalMember.mockResolvedValue({
				organizationId,
				userId,
				descopeUserId: "owner",
				role,
				status: "active",
			});
			const client = createRouterClient(billingContractRouter, {
				context: {
					...context(["billing:manage"], true),
					userId,
					userPermissionOverrides: ["billing:manage"],
				},
			});
			await expect(
				client.revokeHistoricalFreshExecution(revoke),
			).rejects.toMatchObject({ code: "CONFLICT" });
		});
	it("disabled fleet denies revocation before membership", async () => {
		historicalMember.mockReset();
		const ctx = { ...context(["billing:manage"], true), userId };
		ctx.env.TEDIX_FLEET_AUTHORITY_MODE = "disabled";
		const client = createRouterClient(billingContractRouter, { context: ctx });
		await expect(
			client.revokeHistoricalFreshExecution(revoke),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(historicalMember).not.toHaveBeenCalled();
	});
});

describe("complimentary internal plan authority", () => {
	const assignment = {
		organizationId,
		planKey: "enterprise" as const,
		idempotencyKey: "internal-plan-test",
		reason: "Owner authorized complimentary plan",
	};
	beforeEach(() => internalPlanStorage.mockReset());
	for (const human of [true, false]) {
		it(`denies ordinary billing admins (human=${human})`, async () => {
			const client = createRouterClient(billingContractRouter, {
				context: context(
					["billing:read", "billing:manage", "billing:write"],
					human,
				),
			});
			await expect(client.assignInternalPlan(assignment)).rejects.toMatchObject(
				{ code: "FORBIDDEN" },
			);
			expect(internalPlanStorage).not.toHaveBeenCalled();
		});
	}
	it("denies tedi principals even with platform scope", async () => {
		const ctx = {
			...context(["platform:admin"]),
			authType: "tedi",
			tediId: "tedi-test",
			tediScopes: ["platform:admin"],
		} as BaseContext;
		const client = createRouterClient(billingContractRouter, { context: ctx });
		await expect(client.assignInternalPlan(assignment)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(internalPlanStorage).not.toHaveBeenCalled();
	});
	it("admits the platform operator and records its actor", async () => {
		const ctx = context(["platform:admin"]);
		internalPlanStorage.mockRejectedValueOnce(
			new BillingConflictError("Plan assignment key reused"),
		);
		const client = createRouterClient(billingContractRouter, { context: ctx });
		await expect(client.assignInternalPlan(assignment)).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Plan assignment key reused",
		});
		expect(internalPlanStorage).toHaveBeenCalledWith(
			ctx.db,
			assignment,
			{ id: "key", type: "apikey" },
			expect.any(String),
		);
	});
});

describe("Cloudflare account costs require platform authority", () => {
	it("starts the account-wide Usage read only for a platform principal", async () => {
		using runs = vi
			.spyOn(runnerUsage, "readRunnerUsage")
			.mockResolvedValue({ groups: [], unpriced: [], projects: [] });
		using estimates = vi
			.spyOn(runnerUsage, "listWorkOverEstimate")
			.mockResolvedValue([]);
		using outcomes = vi
			.spyOn(attemptOutcomes, "summarizeWorkAttemptOutcomes")
			.mockResolvedValue({ observedAt: "2026-10-08T12:00:00.000Z", rows: [] });
		using reports = vi
			.spyOn(dispatcherHealth, "listDispatcherHealthReports")
			.mockResolvedValue([]);
		using credits = vi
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
		creditStorage.getCreditPoolSnapshot
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce(null);
		const report = {
			rows: [],
			balance: null,
			recentDailyCostMicros: null,
			workersAi: null,
		};
		cloudflareUsageReport.mockReset().mockResolvedValue(report);
		const tenant = createRouterClient(billingContractRouter, {
			context: context(["billing:read"], true),
		});
		const tenantUsage = await tenant.getAgentUsage({ period: "7d" });
		expect(tenantUsage.cloudflare).toBeUndefined();
		expect(cloudflareUsageReport).not.toHaveBeenCalled();
		expect(bedrock).toHaveBeenCalledWith(
			expect.anything(),
			organizationId,
			tenantUsage.from,
			{
				provider: "aws-bedrock",
				to: tenantUsage.to,
			},
		);
		expect(tenantUsage.bedrock).toEqual({
			calls: 2,
			tokens: 800,
			estimatedCostUsd: 0.004,
			unpricedCalls: 0,
		});

		const platformContext = context(["billing:read"], true);
		platformContext.user!.scopes = ["platform:admin"];
		const platform = createRouterClient(billingContractRouter, {
			context: platformContext,
		});
		await expect(
			platform.getAgentUsage({ period: "7d" }),
		).resolves.toMatchObject({ cloudflare: report });
		expect(cloudflareUsageReport).toHaveBeenCalledTimes(1);

		// A stalled side read is dropped, not left to time out the MCP call.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			cloudflareUsageReport.mockReturnValueOnce(new Promise(() => {}));
			creditStorage.getCreditPoolSnapshot.mockResolvedValueOnce(null);
			const stalled = platform.getAgentUsage({ period: "7d" });
			await vi.advanceTimersByTimeAsync(6_000);
			const usage = await stalled;
			expect(usage.cloudflare).toBeUndefined();
			expect(usage.bedrock).toMatchObject({ calls: 2 });
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([false, true])(
		"denies organization billing readers (human=%s)",
		async (human) => {
			cloudflareCosts.mockClear();
			const client = createRouterClient(billingContractRouter, {
				context: context(["billing:read", "billing:manage"], human),
			});
			await expect(
				client.getCloudflareCosts({ day: "2026-11-21" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(cloudflareCosts).not.toHaveBeenCalled();
		},
	);
	it("returns selected month through selected day for a platform operator", async () => {
		cloudflareCosts.mockReset().mockResolvedValue([]);
		const client = createRouterClient(billingContractRouter, {
			context: context(["platform:admin"]),
		});
		await expect(
			client.getCloudflareCosts({ day: "2026-11-21" }),
		).resolves.toEqual({ rows: [] });
		expect(cloudflareCosts).toHaveBeenCalledWith(
			expect.anything(),
			"2026-11-01",
			"2026-11-21",
		);
	});
});

describe("private cost and margin report", () => {
	const window = { from: "2026-11-01", to: "2026-11-30" };
	it("denies customers and organization admins before querying platform data", async () => {
		platformCostMargin.mockReset();
		for (const human of [true, false]) {
			for (const userRole of ["member", "admin", "owner"]) {
				const client = createRouterClient(billingContractRouter, {
					context: {
						...context(["billing:read", "billing:manage"], human),
						userRole,
					},
				});
				await expect(
					client.getPlatformCostMargin(window),
				).rejects.toMatchObject({ code: "FORBIDDEN" });
			}
		}
		expect(platformCostMargin).not.toHaveBeenCalled();
	});
	it("admits a platform admin and rejects an unbounded reporting window", async () => {
		platformCostMargin.mockReset().mockResolvedValue({
			...window,
			products: [],
			meters: [],
			unattributed: [],
			fx: null,
		});
		const ctx = context([], true);
		ctx.user!.scopes = ["platform:admin"];
		const client = createRouterClient(billingContractRouter, { context: ctx });
		await expect(client.getPlatformCostMargin(window)).resolves.toMatchObject(
			window,
		);
		expect(platformCostMargin).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			window,
		);
		await expect(
			client.getPlatformCostMargin({ ...window, to: "2026-12-01" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(platformCostMargin).toHaveBeenCalledTimes(1);
	});
});
