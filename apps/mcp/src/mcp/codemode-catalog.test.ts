import { executeCatalogOperation } from "./codemode-catalog";
/**
 * Locks the contract that `discover.search` and `discover.list_namespaces`
 * preserve `annotations` and `outputSchema` per tool — independent of the
 * MAX_CODEMODE_DESCRIPTION_CHARS budget that drops the compact TS types
 * block from the outer `code` tool description.
 *
 * The catalog is an in-memory data structure built by `buildCatalogProvider`
 * and served by `discover.*` at runtime; it does not live in the description
 * string, so type-budget overflow must not strip these signals.
 *
 * Background: Sam Morrow Part 3 — destructive intent + return shape must
 * survive even when a large tedi (e.g. tedix-unified with 1641 tools across
 * 69 namespaces) blows past the description budget.
 */

import { describe, expect, it, vi } from "vite-plus/test";
import * as z from "zod";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { resolveContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import { createNativeDescriptorLookup } from "./registration/bootstrap";
import { enforceNativeToolScopeGate } from "./tool-registration-policy";

import { catalogToolCallables } from "./codemode-catalog-authorization";
import { buildCatalogProvider } from "./codemode-catalog-provider";
import { createExecutionRefs } from "./codemode-credit-admission";
import { resolveLazyCatalogProvider } from "./codemode-register-discovery";
import { MAX_QUERY_TERMS, searchQueryTerms } from "./codemode-catalog-search";
import * as catalogSearch from "./codemode-catalog-search";
import { withRetiredToolAliases } from "./retired-tool-aliases";
import { addPlatformAliasGroups } from "./codemode-namespace-aliases";
import { platformCallableOwners } from "./codemode-connect-platform";
import type { AppTool, ServerContext } from "./server-context";
import * as tenantProfile from "./tenant-profile-candidate";

it("caps long catalog queries to the first meaningful search terms", () => {
	const words = Array.from({ length: 500 }, (_, index) => `word${index}`);
	const query = `the ${words[0]} ${words.join(" and ")}`;

	expect(searchQueryTerms(query)).toEqual(words.slice(0, MAX_QUERY_TERMS));
});

function tool(overrides: Partial<AppTool>): AppTool {
	return {
		id: `row-${overrides.toolId ?? "tool"}`,
		toolId: "tool_id",
		title: "Tool Title",
		description: "tool description",
		toolTypeId: "rpc",
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		config: null,
		icons: null,
		executionTaskSupport: null,
		annotations: null,
		meta: null,
		invocationStatus: null,
		fileParams: null,
		adapterScope: null,
		resultStrategy: null,
		outputTemplate: null,
		widgetKey: null,
		widgetRoute: null,
		widgetAccessible: null,
		visibility: null,
		widgetDescription: null,
		widgetPrefersBorder: null,
		widgetDomain: null,
		schemaDialect: null,
		schemaSource: null,
		schemaSourceRef: null,
		schemaSourceHash: null,
		schemaSyncedAt: null,
		sortOrder: null,
		enabled: true,
		createdAt: null,
		updatedAt: null,
		...overrides,
	};
}

async function runSearch(
	provider: ReturnType<typeof buildCatalogProvider>,
	query: string,
	limit = 50,
	extra: Record<string, unknown> = {},
): Promise<CatalogSearchResult> {
	const tools = provider.tools as Record<
		string,
		{ execute: (input: unknown) => Promise<unknown> }
	>;
	const exec = tools.search?.execute;
	if (!exec) throw new Error("discover.search not registered");
	// Catalog semantics are asserted on full rows; compact rows have their own case.
	const result = (await exec({
		query,
		limit,
		detail: "full",
		...extra,
	})) as CatalogSearchResult;
	return result;
}

// discover.search returns a plain object — decorated arrays lose their
// expando props at the sandbox RPC boundary.
type CatalogSearchResult = {
	results: Array<Record<string, unknown>>;
	namespaces: Record<string, Record<string, Record<string, unknown>>>;
	meta: Record<string, unknown>;
};

function resultMeta(results: CatalogSearchResult): Record<string, unknown> {
	return results.meta ?? {};
}

describe("discover.describe", () => {
	const row = tool({
		toolId: "work__list_items",
		config: { endpoint: "work/list_items" },
	});
	const context = {
		app: { organizationId: "org-1" },
		appMetadata: {
			mcpConfig: { toolScopes: { [row.toolId]: ["mcp:observe.read"] } },
		},
		callerIdentity: { authType: "oauth", scopes: ["mcp:catalog.read"] },
		loadedTools: new Map([[row.toolId, row]]),
	} as unknown as ServerContext;
	const { describe: describeTool } = buildCatalogProvider(context, undefined)
		.tools as {
		describe: { execute: (input: unknown) => Promise<unknown> };
	};

	it("rejects a 100,000-character callable before scoring suggestions", async () => {
		const distance = vi.spyOn(catalogSearch, "editDistance").mockReturnValue(1);
		try {
			await expect(
				describeTool.execute({ callable: `work.${"x".repeat(99_995)}` }),
			).rejects.toThrow(
				"discover.describe requires an exact namespace.tool callable",
			);
			expect(distance).not.toHaveBeenCalled();

			await expect(
				describeTool.execute(`work.${"x".repeat(251)}`),
			).rejects.toThrow("Closest tool callables: work.list_items");
			expect(distance).toHaveBeenCalled();
		} finally {
			distance.mockRestore();
		}
	});

	it("checks conditional access once when a callable remains unauthorized", async () => {
		const potential = vi
			.spyOn(tenantProfile, "tenantProfileDiscoveryPotential")
			.mockResolvedValue(false);
		try {
			await expect(
				describeTool.execute("work.list_items"),
			).resolves.toMatchObject({
				authorized: false,
				missingScopes: ["mcp:observe.read"],
			});
			expect(potential).toHaveBeenCalledExactlyOnceWith(context, row);
		} finally {
			potential.mockRestore();
		}
	});
});

describe("Jev-backed Code Mode discovery", () => {
	it("calls the governed API only with caller-authorized candidate descriptions", async () => {
		const rankDiscovery = vi.fn(async (_input: unknown) => ({
			rankedIds: ["work.get_item", "work.list_items"],
			executionAttempts: [],
			usagePersistence: "persisted" as const,
		}));
		const ctx = {
			app: { organizationId: "org-1" },
			appMetadata: {
				mcpConfig: {
					toolScopes: {
						work__list_items: ["mcp:observe.read"],
						work__get_item: ["mcp:observe.read"],
						work__delete_item: ["mcp:apps.write"],
					},
				},
			},
			callerIdentity: { authType: "oauth", scopes: ["mcp:observe.read"] },
			loadedTools: new Map<string, AppTool>(
				["list_items", "delete_item", "get_item"].map((name) => [
					`work__${name}`,
					tool({
						toolId: `work__${name}`,
						title: name,
						description: `Manage work items with ${name}`,
						config: { endpoint: `work/${name}` },
					}),
				]),
			),
			apiClient: { cognitiveRuntime: { rankDiscovery } },
		} as unknown as ServerContext;
		const result = await runSearch(
			buildCatalogProvider(ctx, undefined),
			"manage work items",
		);
		expect(rankDiscovery).toHaveBeenCalledOnce();
		expect(
			(rankDiscovery.mock.calls[0]?.[0] as { candidates: unknown[] })
				.candidates,
		).toEqual([
			expect.objectContaining({ id: "work.get_item", kind: "tool" }),
			expect.objectContaining({ id: "work.list_items", kind: "tool" }),
		]);
		expect(
			result.results
				.filter((row) => row.authorized === true)
				.map((row) => row.callable),
		).toEqual(["work.get_item", "work.list_items"]);
		expect(
			result.results.find((row) => row.callable === "work.delete_item"),
		).toMatchObject({ authorized: false });
		expect(resultMeta(result).discovery).toMatchObject({ order: "jev" });
	});
});

describe("discover.search on a multi-organization surface", () => {
	it("discovers one platform callable and routes it only through the selected mount", async () => {
		const organizations = ["alpha", "beta"].map((slug) => ({
			organizationId: `org-${slug}`,
			descopeTenantId: `tenant-${slug}`,
			gatewaySlug: `${slug}-unified`,
		}));
		const rows = ["alpha", "beta"].map((slug) => {
			const namespace = `${slug}_unified_tedix`;
			return tool({
				toolId: `${namespace}__list_records`,
				config: {
					endpoint: "billing/listRecords",
					_aggregateNamespace: namespace,
					_multiOrgOrganizationId: `org-${slug}`,
				},
				inputSchema: {
					type: "object",
					properties: { [slug]: { type: "string" } },
					required: [slug],
				},
			});
		});
		const context = {
			appSlug: "connect",
			appMetadata: { mcpConfig: { multiOrgConsent: true } },
			loadedTools: new Map(rows.map((row) => [row.toolId, row])),
			callerIdentity: {
				authType: "oauth",
				scopes: [],
				verifiedMultiOrgOrganizations: organizations,
			},
		} as unknown as ServerContext;
		const provider = buildCatalogProvider(context, undefined);
		const tools = provider.tools as Record<
			string,
			{ execute: (input: unknown) => Promise<unknown> }
		>;
		expect(
			await tools.list_namespaces!.execute({ countsOnly: true }),
		).toMatchObject({ tedix: 1 });
		expect(
			await tools.list_namespaces!.execute({ includeTools: true }),
		).not.toHaveProperty("beta_unified_tedix");
		const result = await runSearch(provider, "list records", 5);
		expect(
			result.results
				.filter((entry) => entry.tool === "list_records")
				.map((entry) => entry.callable),
		).toEqual(["tedix.list_records"]);
		expect(catalogToolCallables(context, undefined, new Set())).toEqual([
			"tedix.list_records",
		]);
		const scoped = await runSearch(provider, "list records", 5, {
			organization: "beta",
			includeParameters: true,
		});
		expect(scoped.results[0]).toMatchObject({
			callable: "tedix.list_records",
			organization: "org-beta",
			parameters: { required: ["beta"] },
		});
		expect(
			await tools.describe!.execute({
				callable: "tedix.list_records",
				organization: "tenant-beta",
			}),
		).toMatchObject({ organization: "org-beta" });
		expect(
			await tools.describe!.execute("beta_unified_tedix.list_records"),
		).toMatchObject({ parameters: { required: ["beta"] } });

		const alpha = vi.fn(async (_args: unknown) => "alpha");
		const beta = vi.fn(async (_args: unknown) => "beta");
		const switchedGroups = new Map([
			["alpha_unified_tedix", { fns: { list_records: alpha }, schemas: {} }],
			["beta_unified_tedix", { fns: { list_records: beta }, schemas: {} }],
		]);
		const switched = {
			...context,
			callerIdentity: {
				...context.callerIdentity!,
				connectDefaultOrganization: organizations[1],
			},
		};
		const owners = platformCallableOwners(switched, undefined, new Set());
		expect(Object.fromEntries(owners)).toEqual({
			"tedix.list_records": "beta_unified_tedix.list_records",
			"billing.list_records": "beta_unified_tedix.list_records",
		});
		expect(addPlatformAliasGroups(switchedGroups, owners)).toEqual(
			new Set(["tedix", "billing"]),
		);
		for (const callable of ["tedix", "billing"]) {
			expect(
				await switchedGroups.get(callable)!.fns.list_records!({ beta: "flat" }),
			).toBe("beta");
		}
		expect(beta).toHaveBeenCalledTimes(2);
		expect(beta).toHaveBeenLastCalledWith({ beta: "flat" });
		expect(alpha).not.toHaveBeenCalled();
		// Without a selected organization nothing is aliased.
		expect(platformCallableOwners(context, undefined, new Set()).size).toBe(0);
		const switchedCatalog = buildCatalogProvider(switched, undefined);
		const defaultRows = await runSearch(switchedCatalog, "list records", 1, {
			includeParameters: true,
		});
		expect(defaultRows.results[0]).toMatchObject({
			organization: "org-beta",
			parameters: { required: ["beta"] },
		});
	});

	it("gives an organization gateway the same tedix alias with flat arguments", async () => {
		const row = tool({
			toolId: "tedix__list_usage_resets",
			config: {
				endpoint: "billing/listUsageResets",
				_sourceAppSlug: "tedix",
			},
		});
		const context = {
			appSlug: "acme-unified",
			loadedTools: new Map([[row.toolId, row]]),
			callerIdentity: { authType: "oauth", scopes: [] },
		} as unknown as ServerContext;
		const owners = platformCallableOwners(context, undefined, new Set());
		expect(Object.fromEntries(owners)).toEqual({
			"tedix.list_usage_resets": "billing.list_usage_resets",
		});
		const list = vi.fn(async (_args: unknown) => "resets");
		const groups = new Map([
			["billing", { fns: { list_usage_resets: list }, schemas: {} }],
		]);
		expect(addPlatformAliasGroups(groups, owners)).toEqual(new Set(["tedix"]));
		expect(await groups.get("tedix")!.fns.list_usage_resets!({})).toBe(
			"resets",
		);
		expect(list).toHaveBeenCalledExactlyOnceWith({});
	});
});

it("finds a retired Attempt name only by exact search, describe or call", async () => {
	const rows = withRetiredToolAliases([
		tool({
			toolId: "tedix__start_work_attempt",
			config: {
				transport: "rpc",
				endpoint: "workItems/startAttempt",
				nativeDirect: true,
				_aggregateNamespace: "tedix",
			},
		}),
		tool({
			toolId: "ceo__start_work_attempt",
			config: {
				transport: "rpc",
				endpoint: "workItems/startAttempt",
				_aggregateNamespace: "ceo",
				_aggregateTediSlug: "ceo",
			},
		}),
	]);
	expect(rows.map((row) => row.toolId)).toEqual([
		"tedix__start_work_attempt",
		"ceo__start_work_attempt",
		"tedix__start_work_item_attempt",
	]);
	const context = {
		app: { organizationId: "org-1" },
		appSlug: "tedix-unified",
		loadedTools: new Map(rows.map((row) => [row.toolId, row])),
		callerIdentity: { authType: "service", scopes: [] },
	} as unknown as ServerContext;
	const overrides = { tedix: "work" };
	const provider = buildCatalogProvider(context, overrides);
	const tools = provider.tools as Record<
		string,
		{ execute: (input: unknown) => Promise<unknown> }
	>;
	expect(catalogToolCallables(context, overrides, new Set()).sort()).toEqual([
		"ceo.start_work_attempt",
		"work.start_work_attempt",
	]);
	const broad = (await runSearch(provider, "start work attempt")).results.map(
		(row) => row.callable,
	);
	expect(broad).toContain("work.start_work_attempt");
	expect(broad).not.toContain("work.start_work_item_attempt");
	const exact = await runSearch(provider, "start_work_item_attempt", 100, {
		namespace: "work",
		includeMetadata: true,
	});
	expect(exact.results[0]).toMatchObject({
		callable: "work.start_work_item_attempt",
		native: {
			name: "tedix__start_work_item_attempt",
			endpoint: "workItems/startAttempt",
		},
	});
	expect(
		await tools.describe!.execute({ callable: "work.start_work_item_attempt" }),
	).toMatchObject({ callable: "work.start_work_item_attempt" });
});

it("keeps reviewed endpoint floors and denials identical in native discovery", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
	try {
		for (const endpoint of [
			"organizations/cancel",
			"tedis/inspectRuntimeOutbox",
			"workspaceApps/list",
			"providerEvents/list",
			"unreviewed/unknown",
		]) {
			const row = tool({
				toolId: "customer__inspect_endpoint",
				config: {
					transport: "rpc",
					endpoint,
					_aggregateNamespace: "customer",
					_aggregateTediRemoteName: "inspect_endpoint",
				},
				annotations: { readOnlyHint: true },
			});
			for (const scopes of [
				["mcp:catalog.read"],
				["mcp:tedis.read"],
				["mcp:apps.read"],
				["platform:admin"],
			]) {
				const ctx = {
					loadedTools: new Map([[row.toolId, row]]),
					callerIdentity: { authType: "oauth", scopes },
					appMetadata: {
						mcpConfig: { authMode: "authenticated", enforcePolicies: false },
					},
				} as unknown as ServerContext;
				// A platform-admin-only row is hidden from tenants on both paths.
				const settle = (result: Promise<unknown>) =>
					result.then(
						(value) => ({ value }),
						(error: Error) => ({ error: error.message }),
					);
				expect(
					await settle(
						executeCatalogOperation(
							ctx,
							{ transport: "catalog", endpoint: "catalog/search" },
							{ query: "", namespace: "customer" },
						),
					),
				).toEqual(
					await settle(
						runSearch(buildCatalogProvider(ctx, undefined), "", 10, {
							namespace: "customer",
							includeMetadata: true,
						}),
					),
				);
			}
		}
	} finally {
		vi.useRealTimers();
	}
});

it("returns the full native descriptor from a compact gateway row", async () => {
	const full = tool({
		toolId: "customer__list_widgets",
		config: {
			transport: "rpc",
			endpoint: "customer/listWidgets",
			_aggregateNamespace: "customer",
		},
		inputSchema: { type: "object", properties: { limit: { type: "number" } } },
		outputSchema: { type: "object", properties: { count: { type: "number" } } },
	});
	const compact = {
		...full,
		config: { ...full.config, _discoveryShard: true },
		gatewayIndexSource: { slug: "customer", toolId: "list_widgets" },
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
	} satisfies AppTool;
	const loadDiscoveryTool = vi.fn(async () => full);
	const describe = (row: AppTool) =>
		executeCatalogOperation(
			{
				loadedTools: new Map([[row.toolId, row]]),
				callerIdentity: { authType: "service", scopes: ["platform:admin"] },
				loadDiscoveryTool,
			} as unknown as ServerContext,
			{ transport: "catalog", endpoint: "catalog/describe" },
			{ callable: "customer.list_widgets" },
		);

	expect(await describe(compact)).toEqual(await describe(full));
	expect(loadDiscoveryTool).toHaveBeenCalledExactlyOnceWith(compact);
});

it("keeps platform-admin tools out of a tenant caller's discovery", async () => {
	const loadedTools = new Map<string, AppTool>(
		["grant_top_up_credits", "list_credits"].map((name) => [
			`billing__${name}`,
			tool({
				toolId: `billing__${name}`,
				title: name,
				description: `Account credits: ${name}`,
				config: { endpoint: `billing/${name}` },
			}),
		]),
	);
	const providerFor = (scopes: string[]) =>
		buildCatalogProvider(
			{
				appMetadata: {
					mcpConfig: {
						toolScopes: {
							billing__grant_top_up_credits: ["platform:admin"],
							billing__list_credits: ["mcp:observe.read"],
						},
					},
				},
				callerIdentity: { authType: "oauth", scopes },
				loadedTools,
			} as unknown as ServerContext,
			undefined,
		);
	const callables = (result: CatalogSearchResult) =>
		result.results.map((row) => [row.callable, row.authorized]);

	const tenant = providerFor(["mcp:catalog.read"]);
	expect(callables(await runSearch(tenant, "credits"))).toEqual([
		["billing.list_credits", false],
	]);
	await expect(
		(
			tenant.tools as Record<string, { execute: (i: unknown) => unknown }>
		).describe!.execute({ callable: "billing.grant_top_up_credits" }),
	).rejects.toThrow("is not exposed");

	expect(
		callables(await runSearch(providerFor(["platform:admin"]), "credits")),
	).toEqual(
		expect.arrayContaining([
			["billing.grant_top_up_credits", true],
			["billing.list_credits", false],
		]),
	);
});

it("verifies both discovery roles without mounting staff calls for the executor", async () => {
	const member = tool({
		toolId: "billing__get_my_credits",
		description: "Read my credits",
		config: { transport: "rpc", endpoint: "billing/getMyCredits" },
	});
	const staff = [
		["grant_top_up_credits", "grantTopUpCredits"],
		["set_account_credits", "setAccountCredits"],
		["grant_usage_reset", "grantUsageReset"],
	].map(([name, endpoint]) =>
		tool({
			toolId: `billing__${name}`,
			description: "Manage credits",
			config: { transport: "rpc", endpoint: `billing/${endpoint}` },
		}),
	);
	const callerIdentity = {
		authType: "external_agent",
		organizationId: "org-fixture",
		externalAgentSessionId: "session-fixture",
		scopes: ["mcp:catalog.read"],
	};
	const ctx = {
		app: { organizationId: "org-fixture" },
		appSlug: "tedix-unified",
		appMetadata: null,
		callerIdentity,
		loadedTools: new Map([[member.toolId, member]]),
		codeModeCatalogComplete: true,
		traceId: "trace-fixture",
	} as unknown as ServerContext;
	const refs = { ...createExecutionRefs(), executionId: "execution-fixture" };
	const provider = resolveLazyCatalogProvider(
		ctx,
		undefined,
		refs,
		new Set(),
		undefined,
		[member, ...staff],
	);

	await expect(
		provider.fns.verify_role_visibility!({ organization: "another" }),
	).rejects.toThrow("no arguments");
	await expect(provider.fns.verify_role_visibility!()).resolves.toMatchObject({
		pass: true,
		executionId: "execution-fixture",
		traceId: "trace-fixture",
		roles: [
			{ role: "organization_member", platformAdmin: false, staffRows: 0 },
			{ role: "platform_admin", platformAdmin: true, staffRows: 3 },
		],
	});
	expect(ctx.callerIdentity).toBe(callerIdentity);
	expect([...ctx.loadedTools.keys()]).toEqual([member.toolId]);
	const discovery = await provider.fns.search!("credits");
	expect(discovery).toMatchObject({
		results: [expect.objectContaining({ callable: "billing.get_my_credits" })],
	});

	const tenant = { ...ctx, appSlug: "fixture-unified" };
	const tenantProvider = resolveLazyCatalogProvider(
		tenant,
		undefined,
		refs,
		new Set(),
		undefined,
		[member],
	);
	await expect(
		tenantProvider.fns.verify_role_visibility!(),
	).resolves.toMatchObject({
		pass: true,
		roles: [{ staffRows: 0 }, { staffRows: 0 }],
	});

	const otherOrg = {
		...ctx,
		callerIdentity: { ...ctx.callerIdentity!, organizationId: "other-org" },
	};
	const refused = resolveLazyCatalogProvider(
		otherOrg,
		undefined,
		refs,
		new Set(),
		undefined,
		[member, ...staff],
	);
	expect(refused.fns.verify_role_visibility).toBeUndefined();
});
