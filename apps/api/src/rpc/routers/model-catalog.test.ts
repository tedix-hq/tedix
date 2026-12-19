import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import { LOCAL_DEMO_PROJECT_ID } from "@tedix/auth/local-demo";
import { createDbClient } from "@tedix/db/client";
import {
	billingAccounts,
	billingInferencePolicies,
	billingPlanVersions,
	organizations,
	runtimeProfiles,
	policyPacks,
	tedis,
} from "@tedix/db/schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import * as runnerPolicy from "@tedix/db/queries/runner-policy";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { modelCatalogContractRouter } from "./model-catalog";

const catalog = [
	modelCatalogEntry("azure-openai/sample-economy", {
		tier: "economy",
		reasoning: false,
	}),
	modelCatalogEntry("azure-openai/sample-balanced", {
		tier: "balanced",
		lifecycle: "superseded",
	}),
	modelCatalogEntry("azure-openai/sample-frontier", { tier: "frontier" }),
	modelCatalogEntry("workers-ai/@cf/sample/model", { tier: "economy" }),
	modelCatalogEntry("cloudflare/auto", { label: "Auto" }),
	modelCatalogEntry("azure-openai/gpt-6.1-terra", { label: "Terra" }),
];
let sqlite: DatabaseSync;

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const TEDI = "33333333-3333-4333-8333-333333333333";
const OTHER_TEDI = "44444444-4444-4444-8444-444444444444";
const PROFILE = "55555555-5555-4555-8555-555555555555";

/** Both providers wired: gateway BYOK + Azure endpoint + deployment, and the AI binding. */
const FULL_ENV = {
	ENVIRONMENT: "test",
	AI: {},
	AI_GATEWAY_ACCOUNT_ID: "acct",
	AI_GATEWAY_LLM_ID: "gw",
	CF_AI_GATEWAY_TOKEN: "token",
	AZURE_OPENAI_RESOURCE: "tedix-resource",
	AZURE_CHAT_DEPLOYMENT: "sample-economy",
} as unknown as CloudflareEnv;

function client(
	organizationId: string | null,
	options: {
		permissions?: string[];
		env?: CloudflareEnv;
		roles?: string[];
	} = {},
) {
	const context = {
		authType: "user",
		db: createDbClient(createD1Facade(sqlite)) as BaseContext["db"],
		env: options.env ?? FULL_ENV,
		headers: new Headers(),
		organizationId: organizationId ?? undefined,
		url: new URL("https://api/rpc/modelCatalog/list"),
		user: {
			aud: "test",
			dct: "tenant-1",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions: options.permissions ?? ["settings:manage"],
			roles: options.roles ?? [],
			sub: "user-1",
		},
	} as BaseContext;
	return createRouterClient(modelCatalogContractRouter, { context });
}

function seedOrganization(id: string, metadata: unknown = null) {
	sqlite
		.prepare(
			`INSERT INTO organizations (id, name, slug, metadata) VALUES (?, ?, ?, ?)`,
		)
		.run(id, id, id, metadata === null ? null : JSON.stringify(metadata));
}

function seedEntitledOrganization(
	organizationId = ORG,
	{
		metadata,
		periodEnd = "2100-01-01T00:00:00.000Z",
	}: {
		metadata?: unknown;
		periodEnd?: string;
	} = {},
) {
	seedOrganization(organizationId, metadata);
	sqlite
		.prepare(
			`INSERT OR IGNORE INTO billing_plan_versions (
				id, plan_key, version, status, name, included_monthly_credits,
				max_tedis, max_cron_jobs_per_tedi, max_iterations_per_task,
				effective_at, created_at
			) VALUES ('plan-1', 'growth', 1, 'active', 'Growth', 15000, 5, 3, 25,
				'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		)
		.run();
	sqlite
		.prepare(
			`INSERT INTO billing_accounts (
				organization_id, plan_version_id, status, billing_mode, period_start,
				period_end, created_at, updated_at
			) VALUES (?, 'plan-1', 'active', 'stripe', '2026-01-01T00:00:00.000Z', ?,
				'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		)
		.run(organizationId, periodEnd);
}

function seedTedi(input: {
	id: string;
	organizationId: string;
	runtimeOverrides?: unknown;
	runtimeProfileId?: string;
}) {
	sqlite
		.prepare(
			`INSERT INTO tedis (id, organization_id, name, slug, runtime_overrides, runtime_profile_id)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		)
		.run(
			input.id,
			input.organizationId,
			input.id,
			input.id,
			input.runtimeOverrides === undefined
				? null
				: JSON.stringify(input.runtimeOverrides),
			input.runtimeProfileId ?? null,
		);
}

function allowOnlyBalancedTier() {
	sqlite
		.prepare(
			`INSERT INTO billing_inference_policies (
				id, organization_id, scope, subject_key, tedi_id, allowed_model_tiers,
				created_at, updated_at
			) VALUES (?, ?, 'tedi', ?, ?, '["balanced"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		)
		.run("tedi-tier-policy", ORG, TEDI, TEDI);
}

function attachSystemProfile(organizationId: string | null) {
	sqlite
		.prepare(
			`INSERT INTO runtime_profiles (id, organization_id, name, slug, scope, status, version, config, published_at)
			 VALUES (?, ?, 'System', 'system', 'system', 'active', 1, ?, '2026-01-01T00:00:00.000Z')`,
		)
		.run(
			PROFILE,
			organizationId,
			JSON.stringify({
				modelPolicy: { chatModelRef: "azure-openai/sample-balanced" },
			}),
		);
	seedTedi({ id: TEDI, organizationId: ORG, runtimeProfileId: PROFILE });
}

/** The dashboard ModelSection writes exactly this shape. */
function modelOverride(primary: string) {
	return { agents: { defaults: { model: { primary } } } };
}

beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			organizations,
			tedis,
			runtimeProfiles,
			policyPacks,
			billingAccounts,
			billingInferencePolicies,
			billingPlanVersions,
		),
	);
	sqlite
		.prepare(
			"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES ('registry','Registry','model-catalog','system','shared','active',1,'2026-01-01T00:00:00Z','operator',?)",
		)
		.run(JSON.stringify({ modelCatalog: modelCatalogConfig(catalog) }));
});

afterEach(() => sqlite.close());

describe("modelCatalog.list — authz", () => {
	it("returns saved gateway facts to chat without exposing connection details", async () => {
		seedEntitledOrganization();
		const providers = vi
			.spyOn(runnerPolicy, "getOrganizationProviders")
			.mockResolvedValueOnce({
				"gateway/team": {
					kind: "gateway",
					name: "Team",
					enabled: true,
					billing: "Own gateway",
					efforts: [],
					gateway: {
						type: "openai-compatible",
						baseUrl: "https://private.example.test/v1",
						keySecretRef: "TEAM_KEY",
						headerSecretRefs: { "X-Team": "TEAM_HEADER" },
					},
					models: {
						"vendor/chat": {
							limit: { context: 128000 },
							cost: { input: 0, output: 2 },
						},
						partial: { cost: { input: 1 } },
					},
				},
			});
		try {
			const result = await client(ORG, { permissions: ["os:read"] }).list({
				includeDenied: true,
			});
			expect(
				result.models.find((model) => model.ref === "gateway/team/vendor/chat"),
			).toMatchObject({
				contextTokens: 128000,
				gatewayPrice: { inputUsdPerMillion: 0, outputUsdPerMillion: 2 },
			});
			const partial = result.models.find(
				(model) => model.ref === "gateway/team/partial",
			);
			expect(partial).toBeDefined();
			expect(partial).not.toHaveProperty("gatewayPrice");
			expect(JSON.stringify(result)).not.toMatch(
				/private\.example|TEAM_KEY|X-Team|TEAM_HEADER|"token"|"acct"/,
			);
		} finally {
			providers.mockRestore();
		}
	});

	it("returns an empty local catalog while retaining the tedi fence", async () => {
		const env = {
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
		} as CloudflareEnv;
		const local = client(ORG, { env });
		await expect(local.list({})).resolves.toMatchObject({
			models: [],
			selections: [],
			wiredProviders: [],
			routing: {
				modelRef: null,
				detail: expect.stringContaining("local stack"),
			},
		});
		await expect(local.list({ tediId: TEDI })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	it("rejects a user with neither os:read nor settings:manage", async () => {
		seedOrganization(ORG);
		await expect(
			client(ORG, { permissions: ["os:author"] }).list({ includeDenied: true }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("rejects a caller with no organization scope", async () => {
		await expect(
			client(null).list({ includeDenied: true }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("returns the same not-found error for another organization's tedi and an unknown tedi", async () => {
		seedOrganization(ORG);
		seedOrganization(OTHER_ORG);
		seedTedi({ id: OTHER_TEDI, organizationId: OTHER_ORG });
		const catalogClient = client(ORG);
		const notFound = { code: "NOT_FOUND", message: "Tedi not found" };
		await expect(
			catalogClient.list({ tediId: OTHER_TEDI, includeDenied: true }),
		).rejects.toMatchObject(notFound);
		await expect(
			catalogClient.list({ tediId: TEDI, includeDenied: true }),
		).rejects.toMatchObject(notFound);
	});

	it("projects the tedi's organization for a platform admin", async () => {
		seedOrganization(ORG);
		seedEntitledOrganization(OTHER_ORG);
		seedTedi({ id: OTHER_TEDI, organizationId: OTHER_ORG });
		await expect(
			client(ORG, { roles: ["platform-admin"] }).list({
				tediId: OTHER_TEDI,
				includeDenied: false,
			}),
		).resolves.toMatchObject({
			models: expect.arrayContaining([
				expect.objectContaining({ ref: "azure-openai/sample-economy" }),
			]),
		});
	});
});

describe("modelCatalog.list — entitlement gate", () => {
	it.each([
		["absent", "entitlement_not_configured"],
		["expired", "entitlement_period_inactive"],
	])("explains denials when entitlement is %s", async (state, reason) => {
		if (state === "expired") {
			seedEntitledOrganization(ORG, { periodEnd: "2026-02-01T00:00:00.000Z" });
		} else {
			seedOrganization(ORG);
		}
		const { models } = await client(ORG).list({ includeDenied: true });
		expect(models).toMatchObject(
			catalog.map(({ ref }) => ({ ref, allowed: false, deniedBy: { reason } })),
		);
	});
});

it("filters denied tiers while listing a routable superseded model", async () => {
	seedEntitledOrganization();
	seedTedi({ id: TEDI, organizationId: ORG });
	allowOnlyBalancedTier();
	const { models } = await client(ORG).list({
		tediId: TEDI,
		includeDenied: false,
	});
	expect(
		models.find((model) => model.ref === "azure-openai/sample-balanced"),
	).toMatchObject({ selectable: false });
	const refs = models.map((model) => model.ref);
	expect(refs).not.toContain("azure-openai/sample-economy");
	expect(refs).not.toContain("azure-openai/sample-frontier");
});

describe("modelCatalog.list — selection kinds are distinguished", () => {
	it("surfaces a STORED but discarded pin instead of reporting it as simply unset", async () => {
		seedEntitledOrganization();
		// The shape the dashboard's deleted MODEL_OPTIONS list actually wrote.
		seedTedi({
			id: TEDI,
			organizationId: ORG,
			runtimeOverrides: modelOverride("google/gemini-2.5-flash"),
		});
		const result = await client(ORG).list({
			tediId: TEDI,
			includeDenied: true,
		});
		const explicit = result.selections.find(
			(selection) => selection.kind === "tedi_explicit",
		);
		expect(explicit?.status).toBe("unset");
		expect(explicit?.modelRef).toBeNull();
		expect(explicit?.detail).toContain("google/gemini-2.5-flash");
		expect(explicit?.detail).toContain("discarded");
	});

	it("refuses to project a runtime profile owned by another organization", async () => {
		seedEntitledOrganization();
		seedOrganization(OTHER_ORG);
		attachSystemProfile(OTHER_ORG);
		const result = await client(ORG).list({
			tediId: TEDI,
			includeDenied: true,
		});
		const inherited = result.selections.find(
			(selection) => selection.kind === "tedi_inherited",
		);
		expect(inherited?.modelRef).toBeNull();
		expect(inherited?.detail).toContain("different organization");
		// And the row's ref never leaks into the routing answer.
		expect(result.routing.modelRef).toBe("azure-openai/gpt-6.1-terra");
	});

	it("projects an ownerless (NULL organization_id) system profile", async () => {
		seedEntitledOrganization();
		attachSystemProfile(null);
		const result = await client(ORG).list({
			tediId: TEDI,
			includeDenied: true,
		});
		expect(result.routing).toMatchObject({
			modelRef: "azure-openai/sample-balanced",
			selectedBy: "tedi_inherited",
		});
	});
});

it("lists Bedrock only with an explicit AWS account on the gateway binding", async () => {
	seedEntitledOrganization();
	const env = {
		...FULL_ENV,
		CF_AI_GATEWAY_TOKEN: "",
		AI_GATEWAY_BINDING_PROVIDERS: "aws-bedrock",
		AWS_BEDROCK_ACCOUNT_ID: "000000000000",
		AWS_BEDROCK_REGION: "us-east-1",
	};
	expect((await client(ORG, { env }).list({})).wiredProviders).toContain(
		"aws-bedrock",
	);
	const unconfigured = { ...env, AWS_BEDROCK_ACCOUNT_ID: "" };
	expect(
		(await client(ORG, { env: unconfigured }).list({})).wiredProviders,
	).not.toContain("aws-bedrock");
	const otherBinding = { ...env, AI_GATEWAY_BINDING_PROVIDERS: "workers-ai" };
	expect(
		(await client(ORG, { env: otherBinding }).list({})).wiredProviders,
	).not.toContain("aws-bedrock");
});

it("ignores tenant registry metadata and tenant-owned system lookalikes", async () => {
	seedEntitledOrganization(ORG, {
		metadata: {
			modelCatalog: {
				entries: [{ ref: "azure-openai/tenant-spoof", tier: "economy" }],
			},
		},
	});
	sqlite
		.prepare(
			"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,organization_id,published_at,published_by,definition) VALUES ('spoof','Spoof','model-catalog','system','shared','active',99,?,'2026-01-01T00:00:00Z','tenant',?)",
		)
		.run(
			ORG,
			JSON.stringify({
				modelCatalog: modelCatalogConfig([
					modelCatalogEntry("azure-openai/tenant-spoof", { tier: "economy" }),
				]),
			}),
		);
	const result = await client(ORG).list({ includeDenied: true });
	expect(result.models.map((row) => row.ref)).toEqual(
		catalog.map((row) => row.ref),
	);
});

it("does not revive an older registry when the new system head is malformed", async () => {
	seedEntitledOrganization();
	sqlite
		.prepare(
			"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES ('revoked','Revoked','model-catalog','system','shared','active',2,'2026-01-02T00:00:00Z','operator','{}')",
		)
		.run();
	await expect(client(ORG).list({ includeDenied: true })).rejects.toThrow();
});

describe("modelCatalog.list — organization chat model choices", () => {
	const chatModels = {
		hiddenRefs: ["azure-openai/sample-frontier"],
		order: ["cloudflare/auto", "azure-openai/sample-economy"],
		defaultRef: "azure-openai/sample-economy",
		presentationByRef: {
			"azure-openai/sample-frontier": {
				displayName: "Deep analysis",
				note: "For detailed research",
			},
		},
	};

	it("applies organization choices without breaking an existing pin", async () => {
		seedEntitledOrganization(ORG, { metadata: { chatModels } });
		seedTedi({
			id: TEDI,
			organizationId: ORG,
			runtimeOverrides: modelOverride("azure-openai/sample-frontier"),
		});
		const result = await client(ORG).list({
			tediId: TEDI,
			includeDenied: true,
		});
		expect(result.models.slice(0, 2).map((model) => model.ref)).toEqual([
			"cloudflare/auto",
			"azure-openai/sample-economy",
		]);
		const frontier = result.models.find(
			(model) => model.ref === "azure-openai/sample-frontier",
		);
		expect(frontier).toMatchObject({
			selectable: false,
			hiddenByOrganization: true,
			presentation:
				chatModels.presentationByRef["azure-openai/sample-frontier"],
		});
		expect(result.personChatModelRef).toBe("azure-openai/sample-economy");
		expect(result.routing).toMatchObject({
			modelRef: "azure-openai/sample-frontier",
			allowed: true,
		});
	});

	it("does not leak one organization's choices into another", async () => {
		seedOrganization(ORG, { chatModels });
		seedEntitledOrganization(OTHER_ORG);
		const result = await client(OTHER_ORG).list({ includeDenied: true });
		expect(result.models.map((model) => model.ref)).toEqual(
			catalog.map((entry) => entry.ref),
		);
		expect(result.models.some((model) => model.hiddenByOrganization)).toBe(
			false,
		);
		expect(result.models.some((model) => model.presentation)).toBe(false);
	});
});
