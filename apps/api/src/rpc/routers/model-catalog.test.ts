import { createRouterClient } from "@orpc/server";
import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import { LOCAL_DEMO_PROJECT_ID } from "@tedix/auth/local-demo";
import * as runnerPolicy from "@tedix/db/queries/runner-policy";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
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
let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
const query = (sql: string, params?: unknown[]) =>
	core.engine.query(sql, params);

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
		db: core.db,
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
			permissions: options.permissions ?? ["os:read"],
			roles: options.roles ?? [],
			sub: "user-1",
		},
	} as BaseContext;
	return createRouterClient(modelCatalogContractRouter, { context });
}

async function seedOrganization(id: string, metadata: unknown = null) {
	await query(
		`INSERT INTO organizations (id, name, slug, metadata) VALUES ($1, $2, $3, $4)`,
		[id, id, id, metadata === null ? null : JSON.stringify(metadata)],
	);
}

async function seedEntitledOrganization(
	organizationId = ORG,
	{
		metadata,
		periodEnd = "2100-01-01T00:00:00.000Z",
	}: {
		metadata?: unknown;
		periodEnd?: string;
	} = {},
) {
	await seedOrganization(organizationId, metadata);
	await query(
		`INSERT INTO billing_plan_versions (
			id, plan_key, version, status, name, included_monthly_credits,
			max_tedis, max_cron_jobs_per_tedi, max_iterations_per_task,
			effective_at, created_at
		) VALUES ('plan-1', 'growth', 1, 'active', 'Growth', 15000, 5, 3, 25,
			'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
		ON CONFLICT DO NOTHING`,
	);
	await query(
		`INSERT INTO billing_accounts (
			organization_id, plan_version_id, status, billing_mode, period_start,
			period_end, created_at, updated_at
		) VALUES ($1, 'plan-1', 'active', 'stripe', '2026-01-01T00:00:00.000Z', $2,
			'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		[organizationId, periodEnd],
	);
}

async function seedTedi(input: {
	id: string;
	organizationId: string;
	runtimeOverrides?: unknown;
	runtimeProfileId?: string;
}) {
	await query(
		`INSERT INTO tedis (id, organization_id, name, slug, runtime_overrides, runtime_profile_id)
		 VALUES ($1, $2, $3, $4, $5, $6)`,
		[
			input.id,
			input.organizationId,
			input.id,
			input.id,
			input.runtimeOverrides === undefined
				? null
				: JSON.stringify(input.runtimeOverrides),
			input.runtimeProfileId ?? "fixture-runtime",
		],
	);
}

async function allowOnlyBalancedTier() {
	await query(
		`INSERT INTO billing_inference_policies (
			id, organization_id, scope, subject_key, tedi_id, allowed_model_tiers,
			created_at, updated_at
		) VALUES ($1, $2, 'tedi', $3, $4, '["balanced"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		["tedi-tier-policy", ORG, TEDI, TEDI],
	);
}

async function attachSystemProfile(organizationId: string | null) {
	await query(
		`INSERT INTO runtime_profiles (id, organization_id, name, slug, scope, status, version, config, published_at)
		 VALUES ($1, $2, 'System', 'system', 'system', 'active', 1, $3, '2026-01-01T00:00:00.000Z')`,
		[
			PROFILE,
			organizationId,
			JSON.stringify({
				modelPolicy: { chatModelRef: "azure-openai/sample-balanced" },
			}),
		],
	);
	await seedTedi({ id: TEDI, organizationId: ORG, runtimeProfileId: PROFILE });
}

/** The dashboard ModelSection writes exactly this shape. */
function modelOverride(primary: string) {
	return { agents: { defaults: { model: { primary } } } };
}

beforeEach(async () => {
	core = await migratedCoreFixture();
	await query(
		"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES ('registry','Registry','model-catalog','system','shared','active',1,'2026-01-01T00:00:00Z','operator',$1)",
		[JSON.stringify({ modelCatalog: modelCatalogConfig(catalog) })],
	);
});

describe("modelCatalog.list — authz", () => {
	it("returns saved gateway facts to chat without exposing connection details", async () => {
		await seedEntitledOrganization();
		const providers = vi
			.spyOn(runnerPolicy, "getOrganizationRunnerPolicy")
			.mockResolvedValueOnce({
				...platformRunnerPolicy,
				providers: {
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

	it("offers Workers AI models when a local copy has Workers AI", async () => {
		await seedEntitledOrganization(ORG);
		await query("UPDATE policy_packs SET definition=$1", [
			JSON.stringify({
				modelCatalog: modelCatalogConfig([
					modelCatalogEntry("workers-ai/@cf/example/chat"),
				]),
			}),
		]);
		const env = {
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
			AI: {},
		} as unknown as CloudflareEnv;
		await expect(client(ORG, { env }).list({})).resolves.toMatchObject({
			models: [
				{
					ref: "workers-ai/@cf/example/chat",
					allowed: true,
					selectable: true,
				},
			],
		});
	});

	it("offers this computer's models that can use tools", async () => {
		await seedEntitledOrganization(ORG);
		const ids = ["does-tasks", "chat-only"];
		await query("UPDATE policy_packs SET definition=$1", [
			JSON.stringify({
				modelCatalog: modelCatalogConfig(
					ids.map((id) => modelCatalogEntry(`local-openai/${id}`)),
				),
			}),
		]);
		vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) =>
			Response.json(
				url.pathname === "/api/version"
					? { version: "1" }
					: {
							capabilities: String(init?.body).includes("chat-only")
								? ["completion"]
								: ["completion", "tools"],
						},
			),
		);
		const env = {
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
			TEDIX_LOCAL_DEMO_ENABLED: "true",
			TEDIX_LOCAL_INFERENCE_BACKEND: "local",
			TEDIX_LOCAL_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
			TEDIX_LOCAL_MODEL_IDS: ids.join(","),
		} as unknown as CloudflareEnv;
		const { models } = await client(ORG, { env }).list({});
		vi.unstubAllGlobals();
		expect(models).toMatchObject([
			{ ref: "local-openai/does-tasks", allowed: true, selectable: true },
		]);
	});

	it("rejects a user with no os:read grant", async () => {
		await seedOrganization(ORG);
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
		await seedOrganization(ORG);
		await seedOrganization(OTHER_ORG);
		await seedTedi({ id: OTHER_TEDI, organizationId: OTHER_ORG });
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
		await seedOrganization(ORG);
		await seedEntitledOrganization(OTHER_ORG);
		await seedTedi({ id: OTHER_TEDI, organizationId: OTHER_ORG });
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
			await seedEntitledOrganization(ORG, {
				periodEnd: "2026-02-01T00:00:00.000Z",
			});
		} else {
			await seedOrganization(ORG);
		}
		const { models } = await client(ORG).list({ includeDenied: true });
		expect(models).toMatchObject(
			catalog.map(({ ref }) => ({ ref, allowed: false, deniedBy: { reason } })),
		);
	});
});

it("filters denied tiers while listing a routable superseded model", async () => {
	await seedEntitledOrganization();
	await seedTedi({ id: TEDI, organizationId: ORG });
	await allowOnlyBalancedTier();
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
		await seedEntitledOrganization();
		// The shape the dashboard's deleted MODEL_OPTIONS list actually wrote.
		await seedTedi({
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
		await seedEntitledOrganization();
		await seedOrganization(OTHER_ORG);
		await attachSystemProfile(OTHER_ORG);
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
		await seedEntitledOrganization();
		await attachSystemProfile(null);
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
	await seedEntitledOrganization();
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
	await seedEntitledOrganization(ORG, {
		metadata: {
			modelCatalog: {
				entries: [{ ref: "azure-openai/tenant-spoof", tier: "economy" }],
			},
		},
	});
	await query(
		"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,organization_id,published_at,published_by,definition) VALUES ('spoof','Spoof','model-catalog','system','shared','active',99,$1,'2026-01-01T00:00:00Z','tenant',$2)",
		[
			ORG,
			JSON.stringify({
				modelCatalog: modelCatalogConfig([
					modelCatalogEntry("azure-openai/tenant-spoof", { tier: "economy" }),
				]),
			}),
		],
	);
	const result = await client(ORG).list({ includeDenied: true });
	// The tenant's version 99 is not the published one.
	expect(result.catalogVersion).toBe(1);
	expect(result.models.map((row) => row.ref)).toEqual(
		catalog.map((row) => row.ref),
	);
});

it("does not revive an older registry when the new system head is malformed", async () => {
	await seedEntitledOrganization();
	await query(
		"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES ('revoked','Revoked','model-catalog','system','shared','active',2,'2026-01-02T00:00:00Z','operator','{}')",
	);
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

	it("keeps a removed own default visible without offering a replacement", async () => {
		const ref = "gateway/offline/chat";
		await seedEntitledOrganization(ORG, {
			metadata: { chatModels: { hiddenRefs: [], order: [], defaultRef: ref } },
		});
		const projection = await client(ORG).list({ includeDenied: true });
		expect(projection.personChatModelRef).toBe(ref);
		expect(projection.ownChatDefaultRef).toBe(ref);
		expect(projection.models.some((model) => model.ref === ref)).toBe(false);
	});

	it("applies organization choices without breaking an existing pin", async () => {
		await seedEntitledOrganization(ORG, { metadata: { chatModels } });
		await seedTedi({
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
		await seedOrganization(ORG, { chatModels });
		await seedEntitledOrganization(OTHER_ORG);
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
