import { resolveProvider, type ResolvedProvider } from "@cloudflare/codemode";
import {
	CatalogueDescribeInputSchema,
	CatalogueSearchInputSchema,
} from "@tedix/api-contract/schemas/tools";
import { describe, expect, it, vi } from "vite-plus/test";
import { buildCatalogProvider } from "./codemode-catalog-provider";
import { executeCatalogOperation } from "./codemode-catalog";
import { createExecutionRefs } from "./codemode-credit-admission";
import { resolveLazyCatalogProvider } from "./codemode-register-discovery";
import * as catalogHints from "./codemode-catalog-hints";
import { withRetiredToolAliases } from "./with-retired-tool-aliases";
import { withoutPlatformToolCopies } from "./without-platform-tool-copies";
import { codeModeCollisionOwners } from "./codemode-catalog-entries";
import { addPlatformAliasGroups } from "./codemode-namespace-aliases";
import { platformCallableOwners } from "./codemode-connect-platform";
import type { DiscoveryRanker } from "./jev-discovery-ranking";
import type { AppTool, ServerContext } from "./server-context";
import * as tenantProfile from "./tenant-profile-candidate";

function tool(overrides: Partial<AppTool> & Pick<AppTool, "toolId">): AppTool {
	return {
		id: `row-${overrides.toolId}`,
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

type McpConfig = NonNullable<ServerContext["appMetadata"]>["mcpConfig"];

function contextFor(
	rows: AppTool[],
	fields: Partial<
		Pick<
			ServerContext,
			| "appSlug"
			| "callerIdentity"
			| "loadDiscoveryTool"
			| "codeModeCatalogComplete"
			| "traceId"
		>
	> & {
		app?: Pick<ServerContext["app"], "organizationId">;
		appMetadata?: { mcpConfig: Partial<McpConfig> };
		apiClient?: { cognitiveRuntime: { rankDiscovery: DiscoveryRanker } };
	} = {},
): ServerContext {
	return {
		callerIdentity: { authType: "oauth", scopes: [] },
		loadedTools: new Map(rows.map((row) => [row.toolId, row])),
		...fields,
	} as ServerContext;
}

function discovery(context: ServerContext, overrides?: Record<string, string>) {
	return resolveProvider(buildCatalogProvider(context, overrides)).fns;
}

async function search(
	discover: ResolvedProvider["fns"],
	input: string | Record<string, unknown>,
) {
	return (await discover.search!(input)) as {
		results: Array<Record<string, unknown>>;
		meta: Record<string, unknown>;
	};
}

it("points chat tool decisions to a person without changing the catalog or ordinary reads", async () => {
	const api = discovery(
		contextFor([tool({ toolId: "tedis__list_tedi_approvals" })]),
	);
	const request = await search(api, "allow pending tool call in conversation");
	expect(request.meta.guidance).toContain("Tedix OS chat");
	expect(request.results[0]?.guidance).toBe(request.meta.guidance);
	const listing = await search(api, "list tedi approvals");
	expect(listing.results[0]).not.toHaveProperty("guidance");
	expect(listing.meta).not.toHaveProperty("guidance");
});

it("provides dispatch identity only for kernel metadata lookups, without leaking the server URL", async () => {
	const rows = [
		tool({
			toolId: "docs__start_build",
			config: {
				transport: "mcp",
				mcpToolName: "start_build",
				mcpServerUrl: "https://builder.example.test/mcp",
				_aggregateNamespace: "docs",
			},
		}),
	];
	const lookup = async (kernel: boolean) =>
		(
			await search(
				discovery(
					contextFor(rows, {
						callerIdentity: { authType: "service", scopes: [], kernel },
					}),
				),
				{ query: "start_build", includeMetadata: true },
			)
		).results[0]?.wire;
	expect(await lookup(false)).toEqual({ name: "docs__start_build" });
	expect(await lookup(true)).toEqual({
		name: "docs__start_build",
		dispatchHash: expect.any(String),
	});
});

it("bounds the work done for long search queries", async () => {
	const terms = Array.from({ length: 500 }, (_, index) => `word${index}`);
	const result = await search(discovery(contextFor([])), {
		query: `the ${terms[0]} ${terms.join(" and ")}`,
		detail: "full",
	});
	expect(result.meta.discovery).toMatchObject({ terms: terms.slice(0, 16) });
});

describe("discover.describe", () => {
	const row = tool({
		toolId: "work__list_items",
		config: { endpoint: "work/list_items" },
	});
	const context = contextFor([row], {
		appMetadata: {
			mcpConfig: { toolScopes: { [row.toolId]: ["mcp:observe.read"] } },
		},
		callerIdentity: { authType: "oauth", scopes: ["mcp:catalog.read"] },
	});
	const describeTool = discovery(context).describe!;

	it("suggests a tool search or a namespace listing for incomplete names", async () => {
		await expect(describeTool("list_items")).rejects.toThrow(
			'"query":"list_items"',
		);
		await expect(describeTool("work.")).rejects.toThrow('"namespace":"work"');
	});
	it("rejects a 100,000-character callable before scoring suggestions", async () => {
		const distance = vi.spyOn(catalogHints, "editDistance");
		try {
			await expect(
				describeTool({ callable: `work.${"x".repeat(99_995)}` }),
			).rejects.toThrow("received 100000 characters");
			expect(distance).not.toHaveBeenCalled();

			await expect(describeTool(`work.${"x".repeat(251)}`)).rejects.toThrow(
				"Closest tool callables: work.list_items",
			);
		} finally {
			distance.mockRestore();
		}
	});

	it("checks conditional access once when a callable remains unauthorized", async () => {
		const potential = vi
			.spyOn(tenantProfile, "tenantProfileDiscoveryPotential")
			.mockResolvedValue(false);
		try {
			await expect(describeTool("work.list_items")).resolves.toMatchObject({
				authorized: false,
				missingScopes: ["mcp:observe.read"],
			});
			expect(potential).toHaveBeenCalledTimes(1);
		} finally {
			potential.mockRestore();
		}
	});
});

it("answers a plain question with Tedix's own tool on a tie", async () => {
	const rows = [
		tool({
			toolId: "aaa__cancel_theme",
			description: "Cancel this theme",
			toolTypeId: "mcp",
		}),
		tool({
			toolId: "aaa__add_tasks",
			description: "Create a task",
			toolTypeId: "mcp",
		}),
		tool({
			toolId: "tedix__create_work_items",
			description: "Add a task",
			config: { transport: "rpc", endpoint: "workItems/create" },
		}),
	];
	const { results } = await search(
		discovery(contextFor(rows)),
		"where can I add this task",
	);
	expect(results.map((row) => row.callable)).not.toContain("aaa.cancel_theme");
	const created = await search(discovery(contextFor(rows)), "create a to-do");
	expect(created.results[0]!.callable).toBe("work.create_work_items");
});

it("prefers a collection read over a mutation containing a partial word", async () => {
	const discover = discovery(
		contextFor([
			tool({ toolId: "service__install_plugins" }),
			tool({ toolId: "service__list_plugins" }),
		]),
	);
	const result = await search(discover, "show all plugins");
	expect(result.results[0]?.callable).toBe("service.list_plugins");
	const exact = await search(discover, "install_plugins");
	expect(exact.results[0]?.callable).toBe("service.install_plugins");
});

it("prefers Tedix's own tool unless the request names a connected app", async () => {
	const rows = [
		tool({
			toolId: "todoist_tedix__add_comments",
			description: "Add comments to a task",
			toolTypeId: "mcp",
		}),
		tool({
			toolId: "tedix__add_work_item_comment",
			description: "Append discussion to a Work Item",
			config: { transport: "rpc", endpoint: "workItems/addComment" },
		}),
		tool({
			toolId: "tedix__create_os_workspace",
			config: { transport: "rpc", endpoint: "osWorkspaces/create" },
		}),
		tool({
			toolId: "tedix__set_os_workspace_icon",
			config: { transport: "rpc", endpoint: "osWorkspaces/setIcon" },
		}),
	];
	const discover = discovery(contextFor(rows));
	const first = async (query: string) =>
		(await search(discover, query)).results[0]?.callable;
	expect(await first("leave a comment on a task")).toBe(
		"work.add_work_item_comment",
	);
	expect(await first("leave a comment on a todoist task")).toBe(
		"todoist_tedix.add_comments",
	);
	expect(await first("set up a new workspace")).toBe("os.create_os_workspace");
	expect(await first("add_comments")).toBe("todoist_tedix.add_comments");
});

it("matches a named app among several that share a namespace prefix", async () => {
	const discover = discovery(
		contextFor([
			tool({
				toolId: "google_chat_tedix__search_messages",
				description: "Search Google Chat messages",
				toolTypeId: "mcp",
			}),
			tool({
				toolId: "google_gmail_tedix__search_threads",
				description: "Search email threads and their messages in Gmail",
				toolTypeId: "mcp",
			}),
			tool({
				toolId: "tedix_bench__list_conversations",
				description: "List conversations",
				toolTypeId: "mcp",
			}),
			tool({
				toolId: "tedix__list_apps",
				config: { transport: "rpc", endpoint: "apps/list" },
			}),
		]),
	);
	const first = async (query: string) =>
		(await search(discover, query)).results[0]?.callable;
	expect(await first("search Gmail messages")).toBe(
		"google_gmail_tedix.search_threads",
	);
	expect(await first("search Google Gmail messages")).toBe(
		"google_gmail_tedix.search_threads",
	);
	expect(await first("search Google Chat messages")).toBe(
		"google_chat_tedix.search_messages",
	);
	// Tedix's own name in a namespace does not name a connected app.
	expect(await first("list tedix apps")).toBe("apps.list_apps");
});

it("sends only authorized descriptions for ranking and uses the returned order", async () => {
	const rankDiscovery = vi.fn<DiscoveryRanker>(async () => ({
		rankedIds: ["work.list_items", "work.get_item"],
	}));
	const rows = ["list_items", "delete_item", "get_item"].map((name) =>
		tool({
			toolId: `work__${name}`,
			description: `Manage work items with ${name}`,
			config: { endpoint: `work/${name}` },
		}),
	);
	const context = contextFor(rows, {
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
		apiClient: { cognitiveRuntime: { rankDiscovery } },
	});
	const result = await search(discovery(context), "manage work items");
	expect(rankDiscovery).toHaveBeenCalledExactlyOnceWith({
		query: "manage work items",
		candidates: [
			expect.objectContaining({ id: "work.get_item" }),
			expect.objectContaining({ id: "work.list_items" }),
		],
	});
	expect(
		result.results.filter((row) => row.authorized).map((row) => row.callable),
	).toEqual(["work.list_items", "work.get_item"]);
	expect(
		result.results.find((row) => row.callable === "work.delete_item"),
	).toMatchObject({ authorized: false, missingScopes: ["mcp:apps.write"] });
});

it("discovers one platform callable and routes it only through the selected organization", async () => {
	const slugs = ["alpha", "beta"];
	const organizations = slugs.map((slug) => ({
		organizationId: `org-${slug}`,
		descopeTenantId: `tenant-${slug}`,
		gatewaySlug: `${slug}-unified`,
	}));
	const rows = slugs.map((slug) => {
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
	const context = contextFor(rows, {
		appSlug: "connect",
		appMetadata: {
			mcpConfig: { multiOrgConsent: true },
		},
		callerIdentity: {
			authType: "oauth",
			scopes: [],
			verifiedMultiOrgOrganizations: organizations,
		},
	});
	const discover = discovery(context);
	const namespaces = await discover.list_namespaces!({ countsOnly: true });
	expect(namespaces).toMatchObject({ tedix: 1 });
	expect(namespaces).not.toHaveProperty("beta_unified_tedix");
	const result = await search(discover, "list records");
	expect(
		result.results
			.filter((entry) => String(entry.callable).endsWith(".list_records"))
			.map((entry) => entry.callable),
	).toEqual(["tedix.list_records"]);
	const scoped = await search(discover, {
		query: "list records",
		organization: "beta",
		includeParameters: true,
		detail: "full",
	});
	expect(scoped.results[0]).toMatchObject({
		callable: "tedix.list_records",
		organization: "org-beta",
		parameters: { required: ["beta"] },
	});
	expect(
		await discover.describe!({
			callable: "tedix.list_records",
			organization: "tenant-beta",
		}),
	).toMatchObject({ organization: "org-beta" });
	expect(
		await discover.describe!("beta_unified_tedix.list_records"),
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
	expect(platformCallableOwners(context, undefined, new Set()).size).toBe(0);
	addPlatformAliasGroups(switchedGroups, owners);
	await switchedGroups.get("tedix")!.fns.list_records!({ beta: "flat" });
	expect(beta).toHaveBeenCalledExactlyOnceWith({ beta: "flat" });
	expect(alpha).not.toHaveBeenCalled();
	const defaultRows = await search(discovery(switched), {
		query: "list records",
		includeParameters: true,
		detail: "full",
	});
	expect(defaultRows.results[0]).toMatchObject({
		organization: "org-beta",
		parameters: { required: ["beta"] },
	});
});

it("hides retired Attempt names from broad search but resolves exact lookups", async () => {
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
	const context = contextFor(rows, {
		appSlug: "tedix-unified",
		callerIdentity: { authType: "service", scopes: [] },
	});
	const discover = discovery(context, { tedix: "work" });
	const broad = (await search(discover, "start work attempt")).results.map(
		(row) => row.callable,
	);
	expect(broad).toContain("work.start_work_attempt");
	expect(broad).not.toContain("work.start_work_item_attempt");
	const exact = await search(discover, {
		query: "start_work_item_attempt",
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
		await discover.describe!("work.start_work_item_attempt"),
	).toMatchObject({ callable: "work.start_work_item_attempt" });
	await expect(
		discover.describe!("ceo.start_work_item_attempt"),
	).rejects.toThrow("is not exposed");
});

it("hides the CLI projection listing rows but keeps their endpoints callable", async () => {
	const rows = withRetiredToolAliases([
		tool({
			toolId: "tedix__list_work_item_attempts",
			config: {
				transport: "rpc",
				endpoint: "workItems/listAttempts",
				nativeDirect: true,
				_aggregateNamespace: "tedix",
			},
		}),
		tool({
			toolId: "tedix__list_work_attempt_cli_rows",
			config: {
				transport: "rpc",
				endpoint: "workItems/listAttemptCliProjection",
				nativeDirect: true,
				_aggregateNamespace: "tedix",
			},
		}),
	]);
	const context = contextFor(rows, {
		appSlug: "tedix-unified",
		callerIdentity: { authType: "service", scopes: [] },
	});
	const discover = discovery(context, { tedix: "work" });
	const broad = (await search(discover, "list work item attempts")).results.map(
		(row) => row.callable,
	);
	expect(broad).toContain("work.list_work_item_attempts");
	expect(broad).not.toContain("work.list_work_attempt_cli_rows");
	expect(
		await discover.describe!("work.list_work_attempt_cli_rows"),
	).toMatchObject({ callable: "work.list_work_attempt_cli_rows" });
	const exact = await search(discover, {
		query: "list_work_attempt_cli_rows",
		namespace: "work",
		includeMetadata: true,
	});
	expect(exact.results[0]).toMatchObject({
		callable: "work.list_work_attempt_cli_rows",
		native: { endpoint: "workItems/listAttemptCliProjection" },
	});
});

it("keeps the mounted platform tool when a gateway also stores its own copy", () => {
	const row = (toolId: string, endpoint: string, mounted = false) =>
		tool({
			toolId: mounted ? `tedix__${toolId}` : toolId,
			config: { endpoint, ...(mounted && { _sourceAppSlug: "tedix" }) },
		});
	const own = withRetiredToolAliases([
		row("create_os_review_batch", "osShares/reviews/create"),
		// Same name, different endpoint: still a collision that hides both.
		row("list_os_review_feedback", "osReports/listFeedback"),
	]);
	const mounted = withRetiredToolAliases([
		row("create_os_review_batch", "osShares/reviews/create", true),
		row("list_os_review_feedback", "osShares/reviews/listFeedback", true),
	]);
	const collisions = (rows: AppTool[]) => [
		...codeModeCollisionOwners(
			contextFor([...rows, ...mounted]),
			undefined,
		).keys(),
	];
	expect(collisions(own)).toEqual(
		expect.arrayContaining(["os.create_os_review_batch", "os.reviews_create"]),
	);
	expect(collisions(withoutPlatformToolCopies(own, mounted, "code"))).toEqual([
		"os.list_os_review_feedback",
	]);
	expect(
		withoutPlatformToolCopies(own, mounted, "reviews_create").map(
			(kept) => kept.toolId,
		),
	).toEqual(["list_os_review_feedback", "reviews_create"]);
});

it("loads schemas from a compact gateway row only when search requests them", async () => {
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
	const discover = discovery(
		contextFor([compact], {
			callerIdentity: { authType: "service", scopes: ["platform:admin"] },
			loadDiscoveryTool,
		}),
	);

	const compactResult = await search(discover, "list widgets");
	expect(compactResult.results[0]).toMatchObject({
		callable: "customer.list_widgets",
	});
	expect(compactResult.results[0]).not.toHaveProperty("parameters");
	expect(compactResult.results[0]).not.toHaveProperty("outputSchema");
	expect(loadDiscoveryTool).not.toHaveBeenCalled();
	const fullResult = await search(discover, {
		query: "list widgets",
		includeParameters: true,
		includeOutputSchema: true,
		detail: "full",
	});
	expect(fullResult.results[0]).toMatchObject({
		parameters: full.inputSchema,
		outputSchema: full.outputSchema,
	});
	expect(loadDiscoveryTool).toHaveBeenCalledTimes(1);
});

it("keeps native routing and requested schemas in compact catalog replies", async () => {
	const entry = tool({
		toolId: "garden__list_plants",
		config: {
			transport: "rpc",
			endpoint: "garden/listPlants",
			_aggregateNamespace: "garden",
		},
		schemaSource: "orpc",
		schemaSourceRef: "garden/listPlants",
		schemaSourceHash: "fixture-schema-hash",
		schemaSyncedAt: "2026-12-01T00:00:00Z",
		inputSchema: { type: "object", properties: { count: { type: "number" } } },
		outputSchema: {
			type: "object",
			properties: {
				plants: {
					type: "array",
					items: {
						type: "object",
						properties: {
							name: { type: "string" },
							waterEveryDays: { type: "number" },
						},
					},
				},
			},
		},
	});
	const agent = contextFor([entry]);
	const searchConfig = {
		transport: "catalog",
		endpoint: "catalog/search",
	} as const;
	const describeConfig = {
		transport: "catalog",
		endpoint: "catalog/describe",
	} as const;
	const searchInput = { query: "list plants", includeOutputSchema: true };
	const lookup = { callable: "garden.list_plants" };
	const page = await executeCatalogOperation(agent, searchConfig, searchInput);
	const descriptor = await executeCatalogOperation(
		agent,
		describeConfig,
		lookup,
	);
	const fullPage = (await executeCatalogOperation(
		agent,
		searchConfig,
		CatalogueSearchInputSchema.parse({
			...searchInput,
			detail: "full",
		}),
	)) as Record<string, unknown>;
	const fullDescriptor = (await executeCatalogOperation(
		agent,
		describeConfig,
		CatalogueDescribeInputSchema.parse({
			...lookup,
			detail: "full",
		}),
	)) as Record<string, unknown>;
	const { resultType, ...schemas } = fullDescriptor;
	expect(fullPage.namespaces).toHaveProperty("garden.list_plants");
	expect(fullPage.results).toContainEqual(
		expect.objectContaining({
			callable: lookup.callable,
			outputSchema: entry.outputSchema,
		}),
	);
	expect(page).toMatchObject({
		results: fullPage.results,
		meta: { pagination: (fullPage.meta as Record<string, unknown>).pagination },
	});
	expect(page).not.toHaveProperty("namespaces");
	expect(resultType).toContain("waterEveryDays");
	expect(descriptor).toEqual(schemas);
	expect(descriptor).toMatchObject({
		callable: lookup.callable,
		schemaFreshness: { sourceRef: entry.schemaSourceRef },
		outputSchema: entry.outputSchema,
	});
	expect(
		await executeCatalogOperation(
			agent,
			describeConfig,
			CatalogueDescribeInputSchema.parse({
				...lookup,
				includeOutputSchema: false,
			}),
		),
	).toMatchObject({ resultType });
});

it("verifies both discovery roles without exposing staff rows to the executor", async () => {
	const staffTool = (name: string, endpoint: string) =>
		tool({
			toolId: `billing__${name}`,
			description: "Manage credits",
			config: { transport: "rpc", endpoint: `billing/${endpoint}` },
		});
	const topUp = staffTool("grant_top_up_credits", "grantTopUpCredits");

	const member = tool({
		toolId: "billing__get_my_credits",
		description: "Read my credits",
		config: { transport: "rpc", endpoint: "billing/getMyCredits" },
	});
	const callerIdentity = {
		authType: "external_agent",
		organizationId: "org-fixture",
		externalAgentSessionId: "session-fixture",
		scopes: ["mcp:catalog.read"],
	} satisfies NonNullable<ServerContext["callerIdentity"]>;
	const context = contextFor([member, topUp], {
		app: { organizationId: "org-fixture" },
		appSlug: "tedix-unified",
		appMetadata: {
			mcpConfig: { toolScopes: { [topUp.toolId]: ["platform:admin"] } },
		},
		callerIdentity,
		codeModeCatalogComplete: true,
		traceId: "trace-fixture",
	});
	const refs = { ...createExecutionRefs(), executionId: "execution-fixture" };
	const roleTools = [
		member,
		topUp,
		staffTool("set_account_credits", "setAccountCredits"),
		staffTool("grant_usage_reset", "grantUsageReset"),
	];
	const discoverFor = (ctx: ServerContext) =>
		resolveLazyCatalogProvider(
			ctx,
			undefined,
			refs,
			new Set(),
			undefined,
			roleTools,
		).fns;
	const discover = discoverFor(context);

	await expect(
		discover.verify_role_visibility!({ organization: "another" }),
	).rejects.toThrow("no arguments");
	await expect(discover.verify_role_visibility!()).resolves.toMatchObject({
		pass: true,
		executionId: "execution-fixture",
		traceId: "trace-fixture",
		roles: [
			{ role: "organization_member", staffRows: 0 },
			{ role: "platform_admin", staffRows: 3 },
		],
	});
	expect(
		(await search(discover, "credits")).results.map((row) => row.callable),
	).toEqual(["billing.get_my_credits"]);
	await expect(
		discover.describe!("billing.grant_top_up_credits"),
	).rejects.toThrow("is not exposed");

	const otherOrg = {
		...context,
		callerIdentity: { ...callerIdentity, organizationId: "other-org" },
	};
	expect(discoverFor(otherOrg).verify_role_visibility).toBeUndefined();
});
