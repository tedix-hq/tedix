import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { callSandboxFreeCmsProxyTool } from "./cms-proxy";
import {
	cmsDoFetch,
	type CmsProxyContext,
	type ToolResult,
} from "./cms-proxy-runtime";
import { callCmsRest } from "./cms-proxy-rest";
import { clearTenantMcpEras } from "./cms-proxy-tenant-mcp-era";
import { registerCmsProxyTools } from "./cms-proxy-tools";
import { encodeCmsHumanIdentity } from "./cms-human-auth";

import {
	baseContext,
	emdashMcpHandshake,
} from "./__tests__/cms-proxy-fixtures";

beforeEach(() => clearTenantMcpEras());

type Tool = {
	inputSchema: {
		parse(value: unknown): Record<string, unknown>;
		safeParse(value: unknown): { success: boolean };
	};
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
	call: (args: Record<string, unknown>) => Promise<ToolResult>;
};

function registeredTools(ctx: CmsProxyContext = baseContext) {
	const tools = new Map<string, Tool>();
	registerCmsProxyTools(
		{
			registerTool: (name: string, definition: Tool, call: Tool["call"]) => {
				tools.set(name, { ...definition, call });
			},
		} as Parameters<typeof registerCmsProxyTools>[0],
		ctx,
	);
	return tools;
}

describe("CMS public-network fetch", () => {
	it.each(["no caller signal", "active caller signal", "caller cancels"])(
		"bounds a stalled fetch with %s",
		async (scenario) => {
			const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
			const timeout = vi
				.spyOn(AbortSignal, "timeout")
				.mockImplementation(() => nativeTimeout(10));
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
				async (_url, init) =>
					new Promise<Response>((_resolve, reject) => {
						const signal = init?.signal;
						signal?.addEventListener("abort", () => reject(signal.reason), {
							once: true,
						});
					}),
			);
			try {
				const caller = new AbortController();
				const response = cmsDoFetch(baseContext)("https://cms.example.test", {
					signal: scenario === "no caller signal" ? undefined : caller.signal,
				});
				if (scenario === "caller cancels") caller.abort();
				await expect(response).rejects.toMatchObject({
					name: scenario === "caller cancels" ? "AbortError" : "TimeoutError",
				});
				expect(timeout).toHaveBeenCalledWith(120_000);
			} finally {
				fetchMock.mockRestore();
				timeout.mockRestore();
			}
		},
	);
});

describe("native search configuration proxy", () => {
	it("marks search configuration as destructive and rejects non-boolean enablement", () => {
		const tool = registeredTools().get("configure_search")!;
		expect(tool.annotations?.destructiveHint).toBe(true);
		expect(
			tool.inputSchema.safeParse({ collection: "use_cases", enabled: "yes" })
				.success,
		).toBe(false);
	});
	it("forwards a disable request through the sandbox-free proxy", async () => {
		const fetch = vi.fn(async (_request: Request) =>
			Response.json({ success: true, data: {} }),
		);
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: { fetch } as unknown as Fetcher,
		};
		const args = {
			collection: "use_cases",
			enabled: false,
			weights: { title: 2 },
		};
		await callSandboxFreeCmsProxyTool(ctx, "configure_search", args);
		expect(fetch).toHaveBeenCalledTimes(1);
		const request = fetch.mock.calls[0]![0];
		expect(request.method).toBe("POST");
		expect(new URL(request.url).pathname).toBe("/_emdash/api/search/enable");
		expect(await request.json()).toEqual(args);
	});
	it("preserves native permission failures", async () => {
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (_request: Request) =>
					Response.json(
						{
							success: false,
							error: { code: "FORBIDDEN", message: "search:manage required" },
						},
						{ status: 403 },
					),
			} as Fetcher,
		};
		const result = await callCmsRest(ctx, "configure_search", {
			collection: "use_cases",
			enabled: true,
		});
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("search:manage required");
	});
});

describe("Emdash taxonomy and translation proxy", () => {
	it("marks definition deletion as destructive and rejects blank term update locales", () => {
		const tools = registeredTools();
		expect(tools.get("taxonomy_delete")?.annotations?.destructiveHint).toBe(
			true,
		);
		expect(
			tools.get("taxonomy_update_term")?.inputSchema.safeParse({
				taxonomy: "topics",
				termSlug: "climate",
				locale: "",
				label: "Klima",
			}).success,
		).toBe(false);
	});
	it("preserves human attribution and locale routing over Emdash REST", async () => {
		const requests: Array<{
			method: string;
			path: string;
			query: string;
			body: unknown;
			cookie: string | null;
			authorization: string | null;
		}> = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			forwardedAuth: "aaa.bbb.ccc",
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const url = new URL(request.url);
					requests.push({
						method: request.method,
						path: url.pathname,
						query: url.search,
						body: request.body ? await request.json() : undefined,
						cookie: request.headers.get("cookie"),
						authorization: request.headers.get("authorization"),
					});
					return Response.json({ success: true, data: {} });
				},
			} as Fetcher,
		};
		const calls: Array<
			[string, Record<string, unknown>, string, string, string, unknown]
		> = [
			[
				"taxonomy_update",
				{ name: "topics", locale: "de", label: "Themen" },
				"PUT",
				"/taxonomies/topics",
				"?locale=de",
				{ label: "Themen" },
			],
			[
				"taxonomy_list_terms",
				{
					taxonomy: "topics",
					locale: "de",
					includeCounts: false,
					resolveFallback: true,
				},
				"GET",
				"/taxonomies/topics/terms",
				"?locale=de&includeCounts=false&resolveFallback=true",
				undefined,
			],
			[
				"taxonomy_term_translations",
				{ taxonomy: "topics", termSlug: "energy?future", locale: "de" },
				"GET",
				"/taxonomies/topics/terms/energy%3Ffuture/translations",
				"?locale=de",
				undefined,
			],
			[
				"taxonomy_create_term",
				{
					taxonomy: "topics",
					label: "Klima",
					locale: "de",
					translationOf: "term_en",
				},
				"POST",
				"/taxonomies/topics/terms",
				"",
				{ label: "Klima", locale: "de", translationOf: "term_en" },
			],
			[
				"taxonomy_delete_term",
				{ taxonomy: "topics", termSlug: "climate", locale: "de" },
				"DELETE",
				"/taxonomies/topics/terms/climate",
				"?locale=de",
				undefined,
			],
		];
		for (const [name, args, method, path, query, body] of calls) {
			const result = await callCmsRest(ctx, name, args);
			expect(result.isError, name).toBeUndefined();
			expect(requests.at(-1), name).toEqual({
				method,
				path: `/_emdash/api${path}`,
				query,
				body,
				cookie: "DS=aaa.bbb.ccc",
				authorization: null,
			});
		}
	});
});

describe("native Emdash media tool input", () => {
	it.each([
		{ name: "media_list", args: {}, filters: ["mimeType"] },
		{ name: "media_search", args: {}, filters: ["q", "query", "mimeType"] },
		{
			name: "media_providers_browse",
			args: { providerId: "unsplash" },
			filters: ["query", "mimeType"],
		},
	])("bounds cursors and filters for $name", ({ name, args, filters }) => {
		const { inputSchema } = registeredTools().get(name)!;
		expect(
			inputSchema.safeParse({ ...args, cursor: "c".repeat(2048) }).success,
		).toBe(true);
		for (const cursor of ["", "c".repeat(2049)]) {
			expect(inputSchema.safeParse({ ...args, cursor }).success).toBe(false);
		}
		for (const filter of filters) {
			expect(
				inputSchema.safeParse({ ...args, [filter]: "x".repeat(200) }).success,
			).toBe(true);
			expect(
				inputSchema.safeParse({ ...args, [filter]: "x".repeat(201) }).success,
			).toBe(false);
		}
	});
});

describe("Emdash site transfer control tools", () => {
	it("rejects unsupported paging arguments on the binary import bridge", () => {
		const tools = registeredTools(baseContext);
		expect(
			tools.get("site_transfer_create_import")?.inputSchema.safeParse({
				sourceSlug: "source",
				targetSlug: "target",
				exportOperationId: "export_1",
				limit: 3,
			}).success,
		).toBe(false);
	});

	it("marks import execution as destructive and rejects invalid digests", () => {
		const tool = registeredTools(baseContext).get("site_import_start")!;
		expect(tool.annotations?.destructiveHint).toBe(true);
		expect(
			tool.inputSchema.safeParse({
				operationId: "import_1",
				packageDigest: "sha256:bad",
				planDigest: "sha256:bad",
			}).success,
		).toBe(false);
	});

	it("rejects non-admin and missing-PAT calls before tenant dispatch", async () => {
		let requests = 0;
		const cmsDispatch = {
			fetch: async () => {
				requests++;
				throw new Error("unexpected dispatch");
			},
		} as unknown as Fetcher;
		const member = registeredTools({
			...baseContext,
			cmsDispatch,
			serviceApiKey: "ec_pat_secret",
		});
		const forbidden = await member
			.get("site_export_start")!
			.call({ comments: true });
		expect(forbidden.isError).toBe(true);
		expect(forbidden.content[0]?.text).toContain("Platform admin required");
		const admin = registeredTools({
			...baseContext,
			cmsDispatch,
			isPlatformAdmin: true,
		});
		const unauthorized = await admin
			.get("site_transfer_capabilities")!
			.call({});
		expect(unauthorized.isError).toBe(true);
		expect(unauthorized.content[0]?.text).toContain("service PAT");
		expect(requests).toBe(0);
	});

	it("uses native transfer REST for verified humans without substituting a stored PAT", async () => {
		const identity = {
			siteId: "site-one",
			slug: "tedix",
			bundleEtag: "bundle-one",
			tenantId: "tenant-one",
			subject: "human-one",
			email: "human@example.com",
			name: "Human",
			role: 50 as const,
		};
		const calls: Array<{ method: string; path: string; body: unknown }> = [];
		const tools = registeredTools({
			...baseContext,
			isPlatformAdmin: true,
			humanAuthRequired: true,
			humanIdentity: identity,
			serviceApiKey: "ec_pat_do_not_use",
			internalAuthToken: "trusted",
			cmsDispatch: {
				fetch: async (request: Request) => {
					expect(request.headers.get("X-Tedix-CMS-Human-Identity")).toBe(
						encodeCmsHumanIdentity(identity),
					);
					expect(request.headers.has("authorization")).toBe(false);
					expect(request.headers.has("X-Tedix-CMS-Internal-Auth")).toBe(false);
					calls.push({
						method: request.method,
						path: new URL(request.url).pathname,
						body: request.body ? await request.json() : undefined,
					});
					return Response.json({
						success: true,
						data: { operation: { id: "op_1", state: "complete" } },
					});
				},
			} as Fetcher,
		});
		for (const [name, args] of [
			["site_export_start", { comments: false }],
			["site_export_status", { operationId: "op_1" }],
			["site_export_status", { operationId: "op_1", advance: false }],
		] as const)
			expect((await tools.get(name)!.call(args)).isError).toBeUndefined();
		expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
			"POST /_emdash/api/admin/transfer/exports",
			"POST /_emdash/api/admin/transfer/exports/op_1/advance",
			"GET /_emdash/api/admin/transfer/exports/op_1",
		]);
		expect(calls[0]?.body).toEqual({ comments: false });
	});
	it("fails closed on missing human identity and native transfer permission denial", async () => {
		let count = 0;
		const identity = {
			siteId: "site-one",
			slug: "tedix",
			bundleEtag: "bundle-one",
			tenantId: "tenant-one",
			subject: "human-one",
			email: "human@example.com",
			name: "Human",
			role: 40 as const,
		};
		const ctx = {
			...baseContext,
			isPlatformAdmin: true,
			humanAuthRequired: true,
			serviceApiKey: "ec_pat_do_not_use",
			internalAuthToken: "trusted",
			cmsDispatch: {
				fetch: async () => {
					count++;
					return Response.json(
						{
							error: { code: "FORBIDDEN", message: "Missing transfer:export" },
						},
						{ status: 403 },
					);
				},
			} as unknown as Fetcher,
		};
		expect(
			(await registeredTools(ctx).get("site_export_start")!.call({})).isError,
		).toBe(true);
		expect(count).toBe(0);
		const denied = await registeredTools({ ...ctx, humanIdentity: identity })
			.get("site_export_start")!
			.call({});
		expect(denied.isError).toBe(true);
		expect(denied.content[0]?.text).toContain("Missing transfer:export");
		expect(count).toBe(1);
	});

	it("forwards control arguments only to the authorized tenant native MCP endpoint", async () => {
		const calls: Array<{ name: string; arguments: Record<string, unknown> }> =
			[];
		const ctx: CmsProxyContext = {
			...baseContext,
			orgSlug: "transfer-tenant",
			isPlatformAdmin: true,
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					expect(request.url).toBe(
						"https://transfer-tenant.cms.tedix.dev/_emdash/api/mcp",
					);
					expect(request.headers.get("authorization")).toBe(
						"Bearer ec_pat_secret",
					);
					const body = (await request.json()) as {
						id: number;
						method: string;
						params?: { name: string; arguments: Record<string, unknown> };
					};
					const handshake = emdashMcpHandshake(body);
					if (handshake) return handshake;
					calls.push(body.params!);
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							content: [
								{
									type: "text",
									text: JSON.stringify({ id: "export_1", state: "running" }),
								},
							],
						},
					});
				},
			} as Fetcher,
		};
		const result = await registeredTools(ctx)
			.get("site_export_start")!
			.call({ comments: false });
		expect(result.isError).toBeUndefined();
		expect(calls).toMatchObject([
			{ name: "site_export_start", arguments: { comments: false } },
		]);
	});
});

describe("native Emdash collection admin configuration", () => {
	it("preserves native editLocking in create/update REST contracts", async () => {
		const bodies: unknown[] = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					bodies.push(await request.json());
					return Response.json({ success: true, data: {} });
				},
			} as Fetcher,
		};
		const tools = registeredTools(ctx);
		for (const [name, editLocking] of [
			["schema_create_collection", true],
			["schema_update_collection", false],
		] as const) {
			const tool = tools.get(name)!;
			await tool.call(
				tool.inputSchema.parse({
					slug: "pages",
					label: "Pages",
					editLocking,
					routable: false,
					group: "Marketing",
					sortOrder: 2,
				}),
			);
		}
		expect(bodies).toEqual([
			{
				slug: "pages",
				label: "Pages",
				editLocking: true,
				routable: false,
				group: "Marketing",
				sortOrder: 2,
			},
			{
				label: "Pages",
				editLocking: false,
				routable: false,
				group: "Marketing",
				sortOrder: 2,
			},
		]);
	});

	it("forwards editLocking to native MCP without dropping false", async () => {
		const calls: unknown[] = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const body = (await request.json()) as any;
					const handshake = emdashMcpHandshake(body);
					if (handshake) return handshake;
					calls.push(body.params);
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { content: [{ type: "text", text: "{}" }] },
					});
				},
			} as Fetcher,
		};
		await callCmsRest(ctx, "schema_update_collection", {
			slug: "pages",
			editLocking: false,
			routable: false,
			group: null,
			titleField: "name",
		});
		expect(calls).toEqual([
			{
				name: "schema_update_collection",
				arguments: {
					slug: "pages",
					editLocking: false,
					routable: false,
					group: null,
					titleField: "name",
				},
			},
		]);
	});

	it("merges partial admin updates and forwards collection visibility", async () => {
		const requests: Array<{ method: string; path: string; body?: unknown }> =
			[];
		let directGetEnvelope = false;
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (input: Request) => {
					requests.push({
						method: input.method,
						path: new URL(input.url).pathname,
						...(input.method === "PUT" ? { body: await input.json() } : {}),
					});
					const collection = {
						slug: "pages",
						icon: "file-text",
						admin: { listColumns: ["title"], quickCreate: true },
					};
					return Response.json({
						success: true,
						data:
							input.method === "GET" && directGetEnvelope
								? collection
								: { item: collection },
					});
				},
			} as Fetcher,
		};
		const tool = registeredTools(ctx).get("schema_update_collection")!;
		const result = await tool.call({
			slug: "pages",
			admin: { listColumns: [] },
		});
		expect(result.isError).toBeUndefined();
		expect(requests).toEqual([
			{ method: "GET", path: "/_emdash/api/schema/collections/pages" },
			{
				method: "PUT",
				path: "/_emdash/api/schema/collections/pages",
				body: { admin: { listColumns: [], quickCreate: true } },
			},
		]);
		requests.length = 0;
		directGetEnvelope = true;

		const visibility = await tool.call({
			slug: "pages",
			hidden: true,
			admin: { quickCreate: false },
		});
		expect(visibility.isError).toBeUndefined();
		expect(requests).toEqual([
			{ method: "GET", path: "/_emdash/api/schema/collections/pages" },
			{
				method: "PUT",
				path: "/_emdash/api/schema/collections/pages",
				body: {
					hidden: true,
					admin: { listColumns: ["title"], quickCreate: false },
				},
			},
		]);
	});
});

describe("native Emdash relations proxy", () => {
	it("accepts native repeater URL and image subfields for create and update", () => {
		const tools = registeredTools();
		const validation = {
			subFields: [
				{
					slug: "destination",
					label: "Destination",
					type: "url",
					required: true,
				},
				{ slug: "image", label: "Image", type: "image" },
			],
		};
		for (const [name, identity] of [
			["schema_create_field", { slug: "links", label: "Links" }],
			["update_schema_field", { fieldSlug: "links" }],
		] as const) {
			const schema = tools.get(name)!.inputSchema;
			expect(
				schema.parse({
					collection: "pages",
					...identity,
					type: "repeater",
					validation,
				}).validation,
			).toEqual(validation);
			expect(
				schema.safeParse({
					collection: "pages",
					...identity,
					type: "repeater",
					validation: {
						subFields: [{ slug: "bad", label: "Bad", type: "reference" }],
					},
				}).success,
			).toBe(false);
		}
	});

	it("forwards relation, field, and reference writes to the native REST contract", async () => {
		const requests: Array<{ method: string; path: string; body: unknown }> = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					requests.push({
						method: request.method,
						path: new URL(request.url).pathname,
						body: request.body ? await request.json() : undefined,
					});
					return Response.json({ success: true, data: { id: "relation_1" } });
				},
			} as Fetcher,
		};
		await callCmsRest(ctx, "relation_create", {
			slug: "related_posts",
			parentCollection: "posts",
			childCollection: "posts",
			parentLabel: "Related posts",
			childLabel: "Related to",
		});
		await callCmsRest(ctx, "schema_update_field", {
			collection: "posts",
			fieldSlug: "related_posts",
			validation: { relation: "related_posts", relationSide: "parent" },
		});
		const update = registeredTools(ctx).get("content_update")!;
		await update.call(
			update.inputSchema.parse({
				collection: "posts",
				id: "post_1",
				references: { related_posts: ["post_2"] },
				migrateBlocks: true,
				replaceBlocks: false,
				_rev: "rev_1",
			}),
		);
		expect(requests).toMatchObject([
			{
				method: "POST",
				path: "/_emdash/api/relations",
				body: { slug: "related_posts", parentCollection: "posts" },
			},
			{
				method: "PUT",
				path: "/_emdash/api/schema/collections/posts/fields/related_posts",
				body: {
					validation: { relation: "related_posts", relationSide: "parent" },
				},
			},
			{
				method: "PUT",
				path: "/_emdash/api/content/posts/post_1",
				body: {
					references: { related_posts: ["post_2"] },
					migrateBlocks: true,
					replaceBlocks: false,
					_rev: "rev_1",
				},
			},
		]);
	});
});

describe("native Emdash media usage maintenance", () => {
	it("lists a bounded read-only page of collection deletions for platform admins", async () => {
		const requests: Request[] = [];
		const tool = registeredTools({
			...baseContext,
			isPlatformAdmin: true,
			forwardedAuth: "aaa.bbb.ccc",
			cmsDispatch: {
				fetch: async (request: Request) => {
					requests.push(request);
					return Response.json({ success: true, data: { items: [] } });
				},
			} as Fetcher,
		}).get("list_collection_deletions")!;
		expect(tool.annotations?.readOnlyHint).toBe(true);
		expect(tool.inputSchema.safeParse({ state: "complete" }).success).toBe(
			false,
		);
		expect(tool.inputSchema.safeParse({ limit: 101 }).success).toBe(false);
		await tool.call({
			state: "leased",
			limit: 20,
			cursor: "page",
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]?.method).toBe("GET");
		expect(new URL(requests[0]!.url).pathname).toBe(
			"/_emdash/api/admin/media-usage/collection-deletions",
		);
		expect(new URL(requests[0]!.url).search).toBe(
			"?state=leased&limit=20&cursor=page",
		);
		expect(requests[0]?.headers.get("cookie")).toBe("DS=aaa.bbb.ccc");
	});

	it("forwards coverage-aware media reads and paged usage details to Emdash REST", async () => {
		const requests: Request[] = [];
		const tools = registeredTools({
			...baseContext,
			mediaMaintenanceAuthorized: true,
			forwardedAuth: "aaa.bbb.ccc",
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					requests.push(request);
					return Response.json({ success: true, data: { items: [] } });
				},
			} as Fetcher,
		});
		const usage = tools.get("get_media_usage")!;
		expect(usage.annotations?.readOnlyHint).toBe(true);
		expect(
			usage.inputSchema.safeParse({ id: "media-1", limit: 101 }).success,
		).toBe(false);
		await tools.get("media_list")!.call({
			folderId: "unfiled",
			includeUsage: true,
			limit: 20,
		});
		await tools.get("media_get")!.call({ id: "media-1", includeUsage: true });
		await usage.call({ id: "media-1", limit: 10, cursor: "opaque" });
		expect(
			requests.map((request) => [
				request.method,
				new URL(request.url).pathname,
				new URL(request.url).search,
			]),
		).toEqual([
			[
				"GET",
				"/_emdash/api/media",
				"?folderId=unfiled&includeUsage=1&limit=20",
			],
			["GET", "/_emdash/api/media/media-1", "?includeUsage=1"],
			["GET", "/_emdash/api/media/media-1/usage", "?limit=10&cursor=opaque"],
		]);
		for (const request of requests) {
			expect(request.headers.get("cookie")).toBe("DS=aaa.bbb.ccc");
			expect(request.headers.has("authorization")).toBe(false);
		}
	});

	it("denies media usage reads and repairs to tenant members before dispatch", async () => {
		const fetch = vi.fn();
		const tools = registeredTools({
			...baseContext,
			serviceApiKey: "ec_pat_service",
			internalAuthToken: "internal_secret",
			cmsDispatch: { fetch } as unknown as Fetcher,
		});
		expect(
			await tools.get("get_media_usage")!.call({ id: "media-1" }),
		).toMatchObject({
			isError: true,
		});
		expect(
			await tools.get("repair_media_usage")!.call({ scope: "all" }),
		).toMatchObject({
			isError: true,
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it("requires explicit activation and scoped repair inputs and forwards operator identity", async () => {
		const requests: Request[] = [];
		const tools = registeredTools({
			...baseContext,
			isPlatformAdmin: true,
			mediaMaintenanceAuthorized: true,
			forwardedAuth: "aaa.bbb.ccc",
			serviceApiKey: "ec_pat_service",
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					requests.push(request);
					return Response.json({ success: true, data: { status: "complete" } });
				},
			} as Fetcher,
		});
		const repair = tools.get("repair_media_usage")!;
		expect(repair.inputSchema.safeParse({ scope: "collection" }).success).toBe(
			false,
		);
		const activate = tools.get("activate_media_usage")!;
		expect(activate.inputSchema.safeParse({}).success).toBe(false);
		expect(
			activate.inputSchema.safeParse({ writersDrained: false }).success,
		).toBe(false);
		await activate.call(activate.inputSchema.parse({ writersDrained: true }));
		await repair.call(
			repair.inputSchema.parse({
				scope: "collection",
				collection: "posts",
			}),
		);
		expect(
			requests.map((request) => [
				request.method,
				new URL(request.url).pathname,
			]),
		).toEqual([
			["POST", "/_emdash/api/admin/media-usage/activation"],
			["POST", "/_emdash/api/admin/media-usage/repair"],
		]);
		expect(await requests[0]?.json()).toEqual({ writersDrained: true });
		expect(await requests[1]?.json()).toEqual({
			scope: "collection",
			collection: "posts",
		});
		for (const request of requests) {
			expect(request.headers.get("cookie")).toBe("DS=aaa.bbb.ccc");
			expect(request.headers.has("authorization")).toBe(false);
			expect(request.headers.has("x-tedix-cms-internal-auth")).toBe(false);
		}
	});

	it("blocks activation and index advancement before forwarding without platform admin authority", async () => {
		const fetch = vi.fn();
		const tools = registeredTools({
			...baseContext,
			mediaMaintenanceAuthorized: true,
			serviceApiKey: "ec_pat_service",
			internalAuthToken: "internal_secret",
			cmsDispatch: { fetch } as unknown as Fetcher,
		});
		for (const [name, args] of [
			["get_media_usage_activation", {}],
			["activate_media_usage", { writersDrained: true }],
			["get_media_usage_progress", {}],
			["advance_media_usage_index", {}],
			["list_collection_deletions", { state: "leased" }],
		] as const) {
			expect(await tools.get(name)!.call(args)).toMatchObject({
				isError: true,
			});
		}
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("native Emdash media folders", () => {
	it("preserves an explicit folder removal over REST even with a tenant MCP credential", async () => {
		const requests: Request[] = [];
		const tools = registeredTools({
			...baseContext,
			serviceApiKey: "ec_pat_service",
			cmsDispatch: {
				fetch: async (request: Request) => {
					requests.push(request);
					return Response.json({
						success: true,
						data: { item: { id: "folder-1", name: "Assets" }, items: [] },
					});
				},
			} as Fetcher,
		});
		const create = tools.get("create_media_folder")!;
		expect(create.inputSchema.safeParse({ name: "  " }).success).toBe(false);
		const update = tools.get("media_update")!;
		await update.call(
			update.inputSchema.parse({ id: "media-1", folderId: null }),
		);
		expect(requests).toHaveLength(1);
		const [request] = requests;
		expect(request!.method).toBe("PUT");
		expect(new URL(request!.url).pathname).toBe("/_emdash/api/media/media-1");
		expect(await request!.json()).toEqual({ folderId: null });
	});
});
