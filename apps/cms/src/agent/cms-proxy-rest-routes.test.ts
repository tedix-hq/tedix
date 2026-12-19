import { contentUpdateBody } from "emdash/api/schemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { getCmsSiteOverview } from "./cms-proxy-inspection";
import type { CmsProxyContext, ToolResult } from "./cms-proxy-runtime";
import type { ProxyToolSpec } from "./cms-tool-factories";
import { menuSetItems } from "./cms-proxy-menu-items";
import { callCmsRest } from "./cms-proxy-rest";
import { callCmsTransferRest } from "./cms-proxy-transfer-rest";
import { CMS_PROXY_CONTENT_SCHEMAS } from "./cms-proxy-content-schemas";
import { clearTenantMcpEras } from "./cms-proxy-tenant-mcp";
import { registerCmsProxyTools } from "./cms-proxy-tools";

import { baseContext } from "./__tests__/cms-proxy-fixtures";

// Each test starts without a remembered tenant MCP era, so the first native
// call pays the discover probe exactly as a cold isolate does.
beforeEach(() => clearTenantMcpEras());

function restContext(
	fetch: (request: Request) => Promise<Response>,
	overrides: Partial<CmsProxyContext> = {
		internalAuthToken: "internal_secret",
	},
): CmsProxyContext {
	return { ...baseContext, ...overrides, cmsDispatch: { fetch } as Fetcher };
}

type RegisteredTool = {
	inputSchema: ProxyToolSpec["input"];
	outputSchema?: ProxyToolSpec["output"];
	call: (
		args: Record<string, unknown>,
	) => Promise<ToolResult & { structuredContent?: unknown }>;
};

function registeredTools(ctx = baseContext) {
	const tools = new Map<string, RegisteredTool>();
	registerCmsProxyTools(
		{
			registerTool: (
				name: string,
				definition: Omit<RegisteredTool, "call">,
				call: RegisteredTool["call"],
			) => tools.set(name, { ...definition, call }),
		} as unknown as Parameters<typeof registerCmsProxyTools>[0],
		ctx,
	);
	return tools;
}

describe("plugin REST proxy routes", () => {
	it("returns schema-valid plugin inventory and reports a failed updates lookup", async () => {
		const ctx = restContext(async (request) => {
			const path = new URL(request.url).pathname;
			if (path === "/_emdash/api/manifest")
				return Response.json({ data: { collections: [] } });
			if (path === "/_emdash/api/admin/plugins")
				return Response.json({
					data: {
						items: [
							{ id: "config:seo", source: "config", status: "active" },
							{
								id: "registry:example",
								source: "registry",
								status: "active",
							},
						],
					},
				});
			if (path === "/_emdash/api/admin/plugins/updates")
				return Response.json({ error: "UPDATES_UNAVAILABLE" }, { status: 503 });
			throw new Error(`Unexpected CMS route: ${path}`);
		});
		const tools = registeredTools(ctx);
		const list = await tools.get("plugin_list")!.call({ source: "registry" });
		expect(list.structuredContent).toMatchObject({
			items: [{ id: "registry:example" }],
			summary: { total: 1, bySource: { registry: 1 } },
		});
		expect(
			tools.get("plugin_list")!.outputSchema!.safeParse(list.structuredContent)
				.success,
		).toBe(true);

		const status = await tools.get("registry_status")!.call({});
		expect(status.structuredContent).toMatchObject({
			registry: { installationState: "unverified" },
			plugins: { total: 2, registryInstalled: 1 },
			updates: {
				total: 0,
				items: [],
				warning: expect.stringContaining("UPDATES_UNAVAILABLE"),
			},
		});
		expect(status.structuredContent).not.toHaveProperty(
			"registry.sandboxAvailable",
		);
		expect(
			tools
				.get("registry_status")!
				.outputSchema!.safeParse(status.structuredContent).success,
		).toBe(true);
	});

	it("preserves human permission denial for plugin management", async () => {
		const seen: Array<{
			cookie: string | null;
			authorization: string | null;
			internal: string | null;
		}> = [];
		const ctx = restContext(
			async (request) => {
				seen.push({
					cookie: request.headers.get("cookie"),
					authorization: request.headers.get("authorization"),
					internal: request.headers.get("x-tedix-cms-internal-auth"),
				});
				return Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
			},
			{
				forwardedAuth: "aaa.bbb.ccc",
				serviceApiKey: "ec_pat_secret",
				internalAuthToken: "internal_secret",
			},
		);
		for (const name of [
			"plugin_enable",
			"plugin_disable",
			"plugin_settings_get",
			"plugin_settings_update",
		]) {
			const result = await callCmsRest(
				ctx,
				name,
				name === "plugin_settings_update"
					? { id: "forms", values: {} }
					: { id: "forms" },
			);
			expect(result.isError, name).toBe(true);
			expect(result.content[0]?.text).toContain("403");
		}
		expect(seen).toEqual(
			Array.from({ length: 4 }, () => ({
				cookie: "DS=aaa.bbb.ccc",
				authorization: null,
				internal: null,
			})),
		);
	});

	const release = {
		did: "did:plc:publisher",
		slug: "seo-helper",
		version: "1.2.3",
	};

	it.each([
		{ action: "verify", body: release },
		{
			action: "install",
			body: {
				...release,
				acknowledgedDeclaredAccess: { capabilities: ["routes"] },
				acknowledgedMcpTools: [],
				acknowledgedPublicRoutes: ["/contact"],
				acknowledgedProfileCid: "profile",
				acknowledgedReleaseCid: "release",
			},
		},
	])(
		"uses the registry $action endpoint and preserves the release fields",
		async ({ action, body }) => {
			const fetch = vi.fn(async (_request: Request) =>
				Response.json({ data: { id: "registry:did/plugin" } }),
			);
			const result = await callCmsRest(
				restContext(fetch, { serviceApiKey: "ec_pat_secret" }),
				`plugin_${action}`,
				body,
			);
			expect(result.isError).toBeUndefined();
			expect(fetch).toHaveBeenCalledTimes(1);
			const request = fetch.mock.calls[0]![0];
			expect(request.method).toBe("POST");
			expect(new URL(request.url).pathname).toBe(
				`/_emdash/api/admin/plugins/registry/${action}`,
			);
			expect(await request.json()).toEqual(body);
		},
	);
});

describe("get_site_overview", () => {
	it("shows the authenticated site's bundle source", async () => {
		const boundSlugs: string[] = [];
		const ctx = restContext(
			async (request) =>
				Response.json({
					data: new URL(request.url).pathname.endsWith("/schema/collections")
						? { items: [] }
						: {},
				}),
			{
				internalAuthToken: "internal_secret",
				db: {
					prepare(sql: string) {
						return {
							bind(slug: string) {
								boundSlugs.push(slug);
								return {
									raw: async () =>
										sql.includes("cms_sites")
											? [["marketing", "https://tedix.dev/apps/insights/"]]
											: [
													[
														"bundle-12",
														slug,
														12,
														`r2/${slug}/v12`,
														"index.mjs",
														"etag-12",
														"{}",
														`artifacts-commit:${"a".repeat(40)}`,
														1,
														"2026-11-28T00:00:00.000Z",
														"2026-11-28T00:00:00.000Z",
														null,
														null,
													],
												],
								};
							},
						};
					},
				} as unknown as D1Database,
				bundlesBucket: { get: async () => null } as unknown as R2Bucket,
			},
		);
		const result = await getCmsSiteOverview(ctx, {
			includeMenus: false,
			includeTaxonomies: false,
			includePlugins: false,
		});
		const payload = JSON.parse(result.content[0]?.text ?? "{}");
		expect(boundSlugs).toEqual(["tedix", "tedix"]);
		expect(payload.site).toEqual({
			templateSlug: "marketing",
			publicUrl: "https://tedix.dev/apps/insights/",
			activeBundleVersion: 12,
			sourceRevision: { kind: "artifacts_commit", value: "a".repeat(40) },
		});
		expect(result.content[0]?.text).not.toContain("internal_secret");
	});

	it.each(["fields", "empty", "failed", "omitted"])(
		"handles %s collection schemas without inventing empty fields",
		async (mode) => {
			const schemaRequests: string[] = [];
			const ctx = restContext(async (request) => {
				const url = new URL(request.url);
				if (url.pathname.endsWith("/schema/collections"))
					return Response.json({ data: { items: [{ slug: "posts" }] } });
				if (url.pathname.endsWith("/schema/collections/posts")) {
					schemaRequests.push(url.searchParams.get("includeFields") ?? "");
					if (mode === "failed")
						return new Response("schema unavailable", { status: 503 });
					return Response.json({
						data: {
							item: {
								slug: "posts",
								fields:
									mode === "empty"
										? []
										: [
												{ slug: "title", type: "string", required: true },
												{ slug: "content", type: "portableText" },
											],
							},
						},
					});
				}
				return Response.json({ data: {} });
			});
			const result = await getCmsSiteOverview(ctx, {
				includeMenus: false,
				includeTaxonomies: false,
				includePlugins: false,
				maxFieldsPerCollection: mode === "omitted" ? 0 : 1,
			});
			const schemaResult = registeredTools(ctx)
				.get("get_site_overview")!
				.outputSchema!.safeParse(
					(result as ToolResult & { structuredContent?: unknown })
						.structuredContent,
				);
			expect(
				schemaResult?.success,
				JSON.stringify(schemaResult?.error?.issues),
			).toBe(true);
			const payload = JSON.parse(result.content[0]?.text ?? "{}");
			expect(schemaRequests).toEqual(mode === "omitted" ? [] : ["true"]);
			expect(payload.collections[0].fieldCount).toBe(
				mode === "fields" ? 2 : mode === "empty" ? 0 : null,
			);
			expect(payload.collections[0].fields).toEqual(
				mode === "fields"
					? [{ slug: "title", type: "string", required: true }]
					: mode === "empty"
						? []
						: null,
			);
			if (mode === "failed")
				expect(payload.errors.schemas.posts).toContain("schema unavailable");
			else expect(payload.errors).toEqual({});
		},
	);
	it("exposes bounded signed draft previews through the tenant REST route", async () => {
		const preview = registeredTools().get("content_preview_url")!;
		expect(
			preview.inputSchema.safeParse({
				collection: "posts",
				id: "entry-id",
				pathPattern: "https://outside.example/",
			}).success,
		).toBe(false);
		const seen: Array<{
			method: string;
			path: string;
			auth: string | null;
			body: unknown;
		}> = [];
		const ctx = restContext(async (request) => {
			seen.push({
				method: request.method,
				path: new URL(request.url).pathname,
				auth: request.headers.get("x-tedix-cms-internal-auth"),
				body: await request.json(),
			});
			return Response.json({
				success: true,
				data: {
					url: "/de/?_preview=token",
					expiresAt: 2_000_000_000,
				},
			});
		});
		const result = await callCmsRest(ctx, "content_preview_url", {
			collection: "pages",
			id: "home",
			expiresIn: "1h",
			pathPattern: "/de/",
		});
		expect(result.isError).toBeUndefined();
		expect(seen).toEqual([
			{
				method: "POST",
				path: "/_emdash/api/content/pages/home/preview-url",
				auth: "internal_secret",
				body: { expiresIn: "1h", pathPattern: "/de/" },
			},
		]);
		expect(
			preview?.outputSchema?.safeParse(
				(result as { structuredContent?: unknown }).structuredContent,
			).success,
		).toBe(true);
	});
});

describe("native Emdash search REST proxy routes", () => {
	it("does not switch to the service PAT after a human read fails", async () => {
		const seenAuth: string[] = [];
		const ctx = restContext(
			async (request) => {
				seenAuth.push(
					request.headers.get("Authorization") ??
						request.headers.get("Cookie") ??
						"",
				);
				if (!request.headers.has("Authorization")) {
					return new Response("", { status: 500 });
				}
				return Response.json({ data: { items: [] } });
			},
			{
				forwardedAuth: "aaa.bbb.ccc",
				serviceApiKey: "ec_pat_secret",
			},
		);

		const result = await callCmsRest(ctx, "content_list", {
			collection: "posts",
			limit: 1,
		});

		expect(result.isError).toBe(true);
		expect(seenAuth).toEqual(["DS=aaa.bbb.ccc"]);
	});

	it("does not replay a failed human write with internal authority", async () => {
		const seenAuth: string[] = [];
		const ctx = restContext(
			async (request) => {
				seenAuth.push(
					request.headers.get("X-Tedix-CMS-Internal-Auth") ??
						request.headers.get("Cookie") ??
						"",
				);
				if (request.headers.has("Cookie")) {
					throw new Error("simulated forwarded JWT write timeout");
				}
				return Response.json({ data: { id: "item_1" } });
			},
			{
				forwardedAuth: "aaa.bbb.ccc",
				internalAuthToken: "internal_secret",
			},
		);

		const result = await callCmsRest(ctx, "content_create", {
			collection: "posts",
			data: { title: "Smoke" },
		});

		expect(result.isError).toBe(true);
		expect(seenAuth).toEqual(["DS=aaa.bbb.ccc"]);
		expect(
			(result as { structuredContent?: unknown }).structuredContent,
		).toBeUndefined();
	});

	it("surfaces a successful create without an id as ambiguous", async () => {
		const ctx = restContext(async () =>
			Response.json({ success: true, data: {} }),
		);

		const result = await callCmsRest(ctx, "content_create", {
			collection: "posts",
			slug: "ambiguous-draft",
			locale: "en",
			data: { title: "Ambiguous draft" },
		});

		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain(
			"returned no canonical content id",
		);
		expect(result.content[0]?.text).toContain("reconcile the requested slug");
	});

	it("creates full rich content and media in one native request with canonical response", async () => {
		const requests: Array<{
			method: string;
			path: string;
			body: Record<string, unknown>;
		}> = [];
		const hero = { _type: "marketing_hero", headline: "Keep native fields" };
		const content = [
			{ ...hero, _key: "versioned-hero", _version: 2 },
			{ ...hero, _key: "active-hero" },
		];
		const image = {
			id: "media-required",
			provider: "local",
			alt: "Native image",
		};
		const ctx = restContext(async (request) => {
			const body = (await request.json()) as Record<string, unknown>;
			const path = new URL(request.url).pathname;
			requests.push({ method: request.method, path, body });
			return Response.json({
				success: true,
				data: {
					item: { id: "post_1", slug: "large-draft", status: "draft" },
					_rev: "rev_1",
				},
			});
		});

		const result = await callCmsRest(ctx, "content_create", {
			collection: "posts",
			slug: "large-draft",
			status: "draft",
			data: { title: "Large draft", content, image },
			references: { related_posts: ["post_2"] },
		});

		expect(result.isError).toBeUndefined();
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			method: "POST",
			path: "/_emdash/api/content/posts",
			body: {
				slug: "large-draft",
				status: "draft",
				references: { related_posts: ["post_2"] },
				data: { title: "Large draft", content, image },
			},
		});
		const structuredContent = (
			result as { structuredContent?: Record<string, unknown> }
		).structuredContent;
		expect(structuredContent).toMatchObject({
			success: true,
			id: "post_1",
			data: {
				id: "post_1",
				slug: "large-draft",
				data: { title: "Large draft", content, image },
			},
			item: { id: "post_1", slug: "large-draft" },
			_rev: "rev_1",
		});
		expect(
			CMS_PROXY_CONTENT_SCHEMAS.content_create.output.safeParse(
				structuredContent,
			).success,
		).toBe(true);
		expect(JSON.parse(result.content[0]?.text ?? "{}")).toEqual(
			structuredContent,
		);
	});

	it("falls back to content_list author IDs when native authors endpoint is not initialized", async () => {
		const requestedPaths: string[] = [];
		const ctx = restContext(
			async (request) => {
				const url = new URL(request.url);
				requestedPaths.push(`${url.pathname}?${url.searchParams.toString()}`);
				if (url.pathname.endsWith("/authors")) {
					return Response.json(
						{
							error: {
								code: "NOT_CONFIGURED",
								message: "EmDash is not initialized",
							},
						},
						{ status: 500 },
					);
				}
				return Response.json({
					data: {
						items: [
							{
								id: "post_1",
								authorId: "user_author",
								bylines: [
									{
										byline: {
											id: "byline_jordan",
											displayName: "Jordan",
											email: "jordan@example.com",
											avatarStorageKey: "authors/jordan.png",
										},
									},
								],
							},
							{
								id: "post_4",
								authorId: null,
								byline: {
									id: "byline_guest",
									displayName: "Guest Author",
									image: "https://example.com/guest.png",
								},
							},
						],
					},
				});
			},
			{
				serviceApiKey: "ec_pat_secret",
			},
		);

		const result = await callCmsRest(ctx, "list_content_authors", {
			collection: "posts",
		});

		expect(result.isError).toBeUndefined();
		expect(requestedPaths).toEqual([
			"/_emdash/api/content/posts/authors?",
			"/_emdash/api/content/posts?limit=100&orderBy=updatedAt&order=desc",
		]);
		const parsed = JSON.parse(result.content[0]?.text ?? "{}");
		expect(parsed.data.items).toEqual([
			{
				id: "user_author",
				name: "Jordan",
				email: "jordan@example.com",
				avatarUrl: "/_emdash/api/media/file/authors/jordan.png",
				filterableByAuthorId: true,
				filterableBylineId: false,
				source: "content_list_authorId_fallback",
			},
			{
				id: "byline_guest",
				name: "Guest Author",
				email: null,
				avatarUrl: "https://example.com/guest.png",
				filterableByAuthorId: false,
				filterableBylineId: true,
				bylineId: "byline_guest",
				source: "content_list_byline_fallback",
			},
		]);
		expect((result as any).structuredContent.data._tedix.source).toBe(
			"content_list_authorId_fallback",
		);
	});

	it("resolves translated byline IDs and forwards one native filtered page and its cursor", async () => {
		const paths: string[] = [];
		const page = {
			success: true,
			data: {
				items: [{ id: "secondary-credit" }, { id: "inferred-credit" }],
				nextCursor: "native-next",
			},
		};
		const ctx = restContext(async (request) => {
			const url = new URL(request.url);
			paths.push(url.pathname + url.search);
			if (url.pathname.endsWith("/bylines/translated-row"))
				return Response.json({
					success: true,
					data: { id: "translated-row", translationGroup: "jordan-group" },
				});
			if (url.pathname.endsWith("/bylines/jordan-group"))
				return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
			return Response.json(page);
		});
		const result = await callCmsRest(ctx, "list_content_byline_entries", {
			collection: "posts",
			bylineId: "translated-row",
			bylineIds: ["jordan-group"],
			includeInferredBylines: true,
			status: "published",
			locale: "de",
			limit: 2,
			cursor: "native-previous",
		});
		expect(result.isError).toBeUndefined();
		expect(paths).toEqual([
			"/_emdash/api/admin/bylines/translated-row",
			"/_emdash/api/admin/bylines/jordan-group",
			"/_emdash/api/content/posts?status=published&limit=2&cursor=native-previous&locale=de&bylines=jordan-group&includeInferredBylines=1",
		]);
		expect(JSON.parse(result.content[0]?.text ?? "{}")).toEqual(page);
	});

	it("does not mask failed byline resolution or widen an empty byline filter", async () => {
		let calls = 0;
		const ctx = restContext(async () => {
			calls++;
			return Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
		});
		expect(
			(
				await callCmsRest(ctx, "list_content_byline_entries", {
					collection: "posts",
				})
			).isError,
		).toBe(true);
		expect(calls).toBe(0);
		for (const args of [
			{ bylineId: "none" },
			{ bylineIds: Array.from({ length: 26 }, (_, i) => `byline-${i}`) },
		]) {
			expect(
				(
					await callCmsRest(ctx, "list_content_byline_entries", {
						collection: "posts",
						...args,
					})
				).isError,
			).toBe(true);
		}
		expect(calls).toBe(0);
		expect(
			(
				await callCmsRest(ctx, "list_content_byline_entries", {
					collection: "posts",
					bylineId: "restricted",
				})
			).isError,
		).toBe(true);
		expect(calls).toBe(1);
	});

	it.each(["Editor", null])(
		"passes native roleLabel %s without dropping null",
		async (roleLabel) => {
			let saved: unknown;
			const ctx = restContext(async (request) => {
				// Use the installed native write schema that previously stripped role.
				saved = contentUpdateBody.parse(await request.json());
				return Response.json({ success: true, data: saved });
			});
			const result = await callCmsRest(ctx, "content_update", {
				collection: "posts",
				id: "post",
				_rev: "1",
				bylines: [{ bylineId: "author", roleLabel }],
			});
			expect(result.isError).toBeUndefined();
			expect(saved).toMatchObject({
				bylines: [{ bylineId: "author", roleLabel }],
			});
		},
	);

	it("reads the native calendar with canonical bounds and preserves native permission errors", async () => {
		const paths: string[] = [];
		const page = {
			success: true,
			data: {
				items: [
					{
						collection: "posts",
						id: "scheduled",
						locale: "en",
						title: "Scheduled",
						status: "draft",
						kind: "scheduled",
						at: "2026-10-04T00:00:00.000Z",
					},
				],
				nextCursor: "calendar-next",
			},
		};
		const ctx = restContext(async (request) => {
			const url = new URL(request.url);
			paths.push(url.pathname);
			expect(Object.fromEntries(url.searchParams)).toEqual({
				from: "2026-10-01T00:00:00.000Z",
				to: "2026-11-01T00:00:00.000Z",
				limit: "2",
				cursor: "previous",
			});
			return Response.json(page);
		});
		const args = {
			from: "2026-10-01T02:00:00+02:00",
			to: "2026-11-01T00:00:00Z",
			limit: 2,
			cursor: "previous",
		};
		const result = await callCmsRest(ctx, "list_calendar_entries", args);
		expect(result.isError).toBeUndefined();
		expect(paths).toEqual(["/_emdash/api/calendar"]);
		expect(JSON.parse(result.content[0]?.text ?? "{}")).toEqual(page);
	});

	it("uses native range validation for calendar discovery and direct calls", async () => {
		const calendar = registeredTools().get("list_calendar_entries")!;
		const valid = { from: "2026-10-01T00:00:00Z", to: "2026-12-02T00:00:00Z" };
		expect(calendar.inputSchema.safeParse(valid).success).toBe(true);
		const fetch = vi.fn(async () => Response.json({}));
		for (const args of [
			{ ...valid, to: "2026-12-03T00:00:00Z" },
			{ ...valid, to: valid.from },
			{ ...valid, from: "invalid" },
			{ ...valid, limit: 101 },
		]) {
			expect(calendar.inputSchema.safeParse(args).success).toBe(false);
			const result = await callCmsRest(
				restContext(fetch),
				"list_calendar_entries",
				args,
			);
			expect(result.isError).toBe(true);
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each([
		{ action: "delete", method: "DELETE", suffix: "" },
		{
			action: "publish",
			method: "POST",
			suffix: "/publish",
			body: { publishedAt: "2026-06-13T08:00:00Z", _rev: "rev_1" },
		},
		{ action: "compare", method: "GET", suffix: "/compare" },
	])(
		"passes locale through content_$action for slug-based content actions",
		async ({ action, method, suffix, body }) => {
			const fetch = vi.fn(async (_request: Request) =>
				Response.json({ data: { id: "item_1" } }),
			);
			const result = await callCmsRest(
				restContext(fetch, { serviceApiKey: "ec_pat_secret" }),
				`content_${action}`,
				{
					collection: "posts",
					id: "mein-beitrag",
					locale: "de",
					...body,
				},
			);
			expect(result.isError).toBeUndefined();
			expect(fetch).toHaveBeenCalledTimes(1);
			const request = fetch.mock.calls[0]![0];
			const { pathname, search } = new URL(request.url);
			expect(pathname + search).toBe(
				`/_emdash/api/content/posts/mein-beitrag${suffix}?locale=de`,
			);
			expect(request.method).toBe(method);
			expect(request.body ? await request.json() : undefined).toEqual(body);
		},
	);
});

describe("byline schema REST proxy routes", () => {
	it("forwards native Emdash 0.17 byline customFields on update", async () => {
		const seen: Array<{ method: string; path: string; body?: unknown }> = [];
		const ctx = restContext(
			async (request) => {
				const url = new URL(request.url);
				if (request.method === "GET") {
					seen.push({ method: request.method, path: url.pathname });
					return Response.json({
						data: {
							id: "byline_1",
							slug: "lena",
							displayName: "Dr. Lena Example",
							customFields: {},
						},
					});
				}

				const body = await request.json();
				seen.push({ method: request.method, path: url.pathname, body });
				return Response.json({
					data: { id: "byline_1", ...(body as Record<string, unknown>) },
				});
			},
			{
				serviceApiKey: "ec_pat_secret",
			},
		);

		const result = await callCmsRest(ctx, "byline_update", {
			id: "byline_1",
			customFields: { job_title: "Senior Editor" },
		});

		expect(result.isError).toBeUndefined();
		expect(seen).toEqual([
			{ method: "GET", path: "/_emdash/api/admin/bylines/byline_1" },
			{
				method: "PUT",
				path: "/_emdash/api/admin/bylines/byline_1",
				body: {
					slug: "lena",
					displayName: "Dr. Lena Example",
					customFields: { job_title: "Senior Editor" },
				},
			},
		]);
	});
});

describe("REST envelope + cold-start hardening", () => {
	it("retries a cold GET once and normalizes its bare-array list", async () => {
		const menus = [{ name: "main", locale: null, items: [] }];
		let calls = 0;
		const ctx = restContext(async () => {
			calls++;
			if (calls === 1) {
				throw Object.assign(new Error("The operation was aborted"), {
					name: "AbortError",
				});
			}
			return Response.json({ success: true, data: menus });
		});
		const result = await callCmsRest(ctx, "menu_list", {});
		expect(result.isError).toBeUndefined();
		expect(calls).toBe(2);
		const expected = { success: true, data: { items: menus } };
		expect(result).toHaveProperty("structuredContent", expected);
		expect(JSON.parse(result.content[0]!.text)).toEqual(expected);
	});

	it("lets native transfer steps outlive ordinary REST without retrying a timed-out write", async () => {
		vi.useFakeTimers();
		try {
			let calls = 0;
			const ctx = restContext(async (request) => {
				calls++;
				return await new Promise<Response>((_resolve, reject) => {
					request.signal.addEventListener("abort", () =>
						reject(new DOMException("Aborted", "AbortError")),
					);
				});
			});
			let completed = false;
			const pending = callCmsTransferRest(ctx, "site_export_status", {
				operationId: "export-1",
				advance: true,
			}).then((result) => {
				completed = true;
				return result;
			});
			await vi.advanceTimersByTimeAsync(15_001);
			expect(completed).toBe(false);
			expect(calls).toBe(1);
			await vi.advanceTimersByTimeAsync(104_999);
			const result = await pending;
			expect(result.isError).toBe(true);
			expect(result.content[0]?.text).toContain("timed out after 120000ms");
			expect(calls).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("never retries a write after a timeout", async () => {
		let calls = 0;
		const ctx = restContext(async () => {
			calls++;
			throw Object.assign(new Error("The operation was aborted"), {
				name: "AbortError",
			});
		});
		const result = await callCmsRest(ctx, "menu_create", { name: "main" });
		expect(result.isError).toBe(true);
		expect(calls).toBe(1);
		expect(result.content[0]?.text).toMatch(/timed out/);
	});
});

describe("menu_set_items", () => {
	it.each([200, 401])(
		"uses one atomic PUT under the human identity for HTTP %s",
		async (status) => {
			const requests: Request[] = [];
			const ctx = restContext(
				async (request) => {
					requests.push(request);
					return Response.json(
						status === 200
							? { success: true, data: { name: "primary", itemCount: 1 } }
							: { error: { code: "UNAUTHORIZED" } },
						{ status },
					);
				},
				{
					forwardedAuth: "aaa.bbb.ccc",
					serviceApiKey: "ec_pat_secret",
					internalAuthToken: "internal_secret",
				},
			);
			const items = [{ label: "Home", type: "custom", customUrl: "/" }];
			const result = await menuSetItems(ctx, {
				name: "primary",
				locale: "de",
				items,
			});

			expect(result.isError).toBe(status === 401 ? true : undefined);
			expect(requests).toHaveLength(1);
			const [request] = requests;
			expect(request!.method).toBe("PUT");
			const { pathname, search } = new URL(request!.url);
			expect(pathname + search).toBe(
				"/_emdash/api/menus/primary/items?locale=de",
			);
			expect(request!.headers.get("cookie")).toBe("DS=aaa.bbb.ccc");
			expect(request!.headers.get("authorization")).toBeNull();
			expect(request!.headers.get("x-tedix-cms-internal-auth")).toBeNull();
			expect(await request!.json()).toEqual({ items });
		},
	);

	it.each([400, 401])(
		"does not turn discovery or auth errors into decomposed menu writes (%s)",
		async (status) => {
			const paths: string[] = [];
			const ctx = restContext(
				async (request) => {
					const path = new URL(request.url).pathname;
					paths.push(path);
					expect(request.headers.get("authorization")).toBe(
						"Bearer ec_pat_secret",
					);
					if (path.endsWith("/mcp"))
						return new Response(
							status === 400
								? "Bad Request: Unsupported protocol version: 2026-07-28"
								: "Unauthorized",
							{ status },
						);
					if (request.method === "GET")
						return Response.json({ data: { items: [] } });
					return Response.json({ data: { id: "home" } });
				},
				{
					serviceApiKey: "ec_pat_secret",
				},
			);
			const result = await menuSetItems(ctx, {
				name: "primary",
				locale: "en",
				items: [{ label: "Home", type: "custom", customUrl: "/" }],
			});
			expect(result.isError).toBe(true);
			// A non-JSON-RPC 400 on the probe is a legacy signal, so the SDK tries
			// `initialize` (also rejected); a 401 stops at the probe. Either way no
			// request leaves the MCP endpoint for decomposed REST writes.
			expect(paths).toEqual(
				status === 400
					? ["/_emdash/api/mcp", "/_emdash/api/mcp"]
					: ["/_emdash/api/mcp"],
			);
		},
	);

	it("recovers a read through internal REST auth when tenant MCP discovery is unauthorized", async () => {
		const calls: Array<{ path: string; internal: boolean }> = [];
		const ctx = restContext(
			async (request) => {
				const path = new URL(request.url).pathname;
				const internal =
					request.headers.get("X-Tedix-CMS-Internal-Auth") ===
					"internal_secret";
				calls.push({ path, internal });
				if (!internal)
					return new Response("Not authenticated", { status: 401 });
				return Response.json({ success: true, data: { items: [] } });
			},
			{
				serviceApiKey: "ec_pat_secret",
				internalAuthToken: "internal_secret",
			},
		);

		const result = await callCmsRest(ctx, "content_list", {
			collection: "posts",
			status: "published",
		});

		expect(result.isError).toBeUndefined();
		expect(calls).toEqual([
			{ path: "/_emdash/api/mcp", internal: false },
			{ path: "/_emdash/api/content/posts", internal: true },
		]);
	});
});

describe("redirect rules and 404 log REST proxy routes", () => {
	it.each([
		[
			"list_redirects",
			"GET",
			"/redirects?enabled=false&limit=5",
			{ enabled: false, limit: 5 },
		],
		[
			"create_redirect",
			"POST",
			"/redirects",
			{ source: "/old", type: 410 },
			{ source: "/old", type: 410 },
		],
	] as const)(
		"%s sends only supplied fields to the native route",
		async (tool, method, path, args, body?) => {
			const fetch = vi.fn(async (_request: Request) =>
				Response.json({ success: true, data: { items: [] } }),
			);
			const result = await callCmsRest(
				restContext(fetch, { serviceApiKey: "ec_pat_secret" }),
				tool,
				args,
			);
			expect(result.isError).toBeUndefined();
			expect(fetch).toHaveBeenCalledTimes(1);
			const request = fetch.mock.calls[0]![0];
			const { pathname, search } = new URL(request.url);
			expect(pathname + search).toBe(`/_emdash/api${path}`);
			expect(request.method).toBe(method);
			expect(request.body ? await request.json() : undefined).toEqual(body);
		},
	);

	it("requires a destination for 3xx rules but not for 410", () => {
		const create = registeredTools().get("create_redirect")!.inputSchema;
		expect(create.safeParse({ source: "/old" }).success).toBe(false);
		expect(create.safeParse({ source: "/old", type: 308 }).success).toBe(false);
		expect(
			create.safeParse({ source: "/old", destination: "/new" }).success,
		).toBe(true);
		expect(create.safeParse({ source: "/old", type: 410 }).success).toBe(true);
		expect(create.safeParse({ source: "/old", type: 303 }).success).toBe(false);
	});
});
