import { migratedCoreFixture } from "../../../test/core-postgres";
/**
 * Runtime-entitlement operator read: the projection must mirror what the
 * admission path enforces — same query, same activity computation, same
 * resolved model policy — against a real D1 facade.
 */
import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { runtimeEntitlementsContractRouter } from "./runtime-entitlements";

let core: Awaited<ReturnType<typeof migratedCoreFixture>>;

function context(
	organizationId: string | null,
	permissions: string[] = ["settings:manage"],
): BaseContext {
	return {
		authType: "user",
		db: core.db as BaseContext["db"],
		env: {
			ENVIRONMENT: "test",
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
		} as CloudflareEnv,
		headers: new Headers(),
		organizationId: organizationId ?? undefined,
		url: new URL("https://api/rpc/runtimeEntitlements/get"),
		user: {
			aud: "test",
			dct: "tenant-1",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions,
			roles: [],
			sub: "user-1",
		},
	} as BaseContext;
}

function client(organizationId: string | null, permissions?: string[]) {
	return createRouterClient(runtimeEntitlementsContractRouter, {
		context: context(organizationId, permissions),
	});
}

async function seedOrganization(id: string, metadata: unknown = null) {
	await core.engine.query(
		`INSERT INTO organizations (id, name, slug, metadata) VALUES ($1, $2, $3, $4)`,
		[id, id, id, metadata === null ? null : JSON.stringify(metadata)],
	);
}

async function seedPlan(id: string, name: string) {
	await core.engine.query(
		`INSERT INTO billing_plan_versions (
				id, plan_key, version, status, name, included_monthly_credits,
				max_tedis, max_cron_jobs_per_tedi, max_iterations_per_task,
				effective_at, created_at
			) VALUES ($1, 'growth', 1, 'active', $2, 15000, 5, 3, 25,
				'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		[id, name],
	);
}

async function seedAccount(input: {
	organizationId: string;
	planVersionId: string;
	status: string;
	periodStart: string;
	periodEnd: string;
}) {
	await core.engine.query(
		`INSERT INTO billing_accounts (
				organization_id, plan_version_id, status, billing_mode, period_start,
				period_end, created_at, updated_at
			) VALUES ($1, $2, $3, 'stripe', $4, $5,
				'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		[
			input.organizationId,
			input.planVersionId,
			input.status,
			input.periodStart,
			input.periodEnd,
		],
	);
}

async function seedOrganizationPolicy(input: {
	organizationId: string;
	allowedModelTiers: string[];
}) {
	await core.engine.query(
		`INSERT INTO billing_inference_policies (
				id, organization_id, scope, subject_key, allowed_model_tiers,
				created_at, updated_at
			) VALUES ($1, $2, 'organization', 'organization', $3,
				'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		[
			`policy:${input.organizationId}`,
			input.organizationId,
			JSON.stringify(input.allowedModelTiers),
		],
	);
}

const FUTURE = "2100-01-01T00:00:00.000Z";
const PAST_START = "2026-01-01T00:00:00.000Z";
const PAST_END = "2026-02-01T00:00:00.000Z";

describe("runtimeEntitlements.get", () => {
	beforeEach(async () => {
		core = await migratedCoreFixture();
	});

	it("projects the active entitlement with the admission path's resolved policy", async () => {
		await seedOrganization("org-1");
		await seedPlan("plan-1", "Growth");
		await seedAccount({
			organizationId: "org-1",
			planVersionId: "plan-1",
			status: "active",
			periodStart: PAST_START,
			periodEnd: FUTURE,
		});
		await seedOrganizationPolicy({
			organizationId: "org-1",
			allowedModelTiers: ["balanced", "frontier"],
		});
		await expect(client("org-1").get({})).resolves.toEqual({
			entitlement: {
				planKey: "growth",
				planName: "Growth",
				status: "active",
				periodStart: PAST_START,
				periodEnd: FUTURE,
				active: true,
				settlementMode: "managed",
				source: "managed-plan",
				version: 1,
			},
			modelPolicy: {
				allowedModelTiers: ["balanced", "frontier"],
			},
		});
	});

	it("computes active=false for a suspended entitlement — the state that blocks kernel chat", async () => {
		await seedOrganization("org-1");
		await seedPlan("plan-1", "Growth");
		await seedAccount({
			organizationId: "org-1",
			planVersionId: "plan-1",
			status: "suspended",
			periodStart: PAST_START,
			periodEnd: FUTURE,
		});
		const result = await client("org-1").get({});
		expect(result.entitlement).toMatchObject({
			status: "suspended",
			active: false,
		});
	});

	it("computes active=false when the effective period has lapsed, even on an active status", async () => {
		await seedOrganization("org-1");
		await seedPlan("plan-1", "Growth");
		await seedAccount({
			organizationId: "org-1",
			planVersionId: "plan-1",
			status: "active",
			periodStart: PAST_START,
			periodEnd: PAST_END,
		});
		const result = await client("org-1").get({});
		expect(result.entitlement).toMatchObject({
			status: "active",
			active: false,
		});
	});

	it("scopes the read to the caller's organization", async () => {
		await seedOrganization("org-1");
		await seedOrganization("org-2");
		await seedPlan("plan-1", "Growth");
		await seedAccount({
			organizationId: "org-1",
			planVersionId: "plan-1",
			status: "active",
			periodStart: PAST_START,
			periodEnd: FUTURE,
		});
		await seedOrganizationPolicy({
			organizationId: "org-1",
			allowedModelTiers: ["frontier"],
		});
		await expect(client("org-2").get({})).resolves.toEqual({
			entitlement: null,
			modelPolicy: null,
		});
	});

	it("admits a user with only the os:read verb", async () => {
		await seedOrganization("org-1");
		await expect(client("org-1", ["os:read"]).get({})).resolves.toEqual({
			entitlement: null,
			modelPolicy: null,
		});
	});

	it("rejects a user with neither os:read nor settings:manage", async () => {
		await seedOrganization("org-1");
		await expect(client("org-1", []).get({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			client("org-1", ["os:author", "os:run"]).get({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("rejects a caller with no organization scope", async () => {
		await expect(client(null).get({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});
it("service transport cannot spoof direct-kernel admission with source or null attribution", async () => {
	const ctx = context("org-1");
	ctx.headers.set("X-Service-Binding", "true");
	ctx.env = {
		...ctx.env,
		TEDIX_BILLING_SETTLEMENT_MODE: "external",
		SECRETS_MASTER_KEY: "secret",
	};
	const rpc = createRouterClient(runtimeEntitlementsContractRouter, {
		context: ctx,
	});
	await expect(
		rpc.authorizeInference({
			organizationId: "org-1",
			tediId: null,
			settlementMode: "external",
			source: "kernel",
			execution: {
				provider: "workers-ai",
				requestModel: "@cf/test",
				gatewayAccountId: "account",
				gatewayId: "gateway",
				transportKind: "workers-ai-binding",
				apiKind: "workers-ai-chat",
				providerResource: null,
				providerOrigin: null,
				deployment: null,
			},
			workItemId: null,
			estimatedInputTokens: 1,
			estimatedOutputTokens: 1,
			runId: null,
			idempotencyKey: "remote-kernel",
			originToken: "invalid",
		}),
	).rejects.toThrow(/signature/);
});
