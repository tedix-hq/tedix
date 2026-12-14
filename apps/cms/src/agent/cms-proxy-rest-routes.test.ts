import { contentUpdateBody, calendarQuery } from "emdash/api/schemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	getCmsSiteOverview,
	pluginRegistrySignalSummary,
} from "./cms-proxy-inspection";
import { type CmsProxyContext } from "./cms-proxy-runtime";
import {
	callCmsRest,
	callCmsTransferRest,
	menuSetItems,
} from "./cms-proxy-rest";
import { CMS_PROXY_CONTENT_SCHEMAS } from "./cms-proxy-content-schemas";
import { clearTenantMcpEras } from "./cms-proxy-tenant-mcp";
import { registerCmsProxyTools } from "./cms-proxy-tools";

import {
	baseContext,
	emdashMcpHandshake,
	EMDASH_HANDSHAKE,
} from "./__tests__/cms-proxy-fixtures";

// Each test starts without a remembered tenant MCP era, so the first native
// call pays the discover probe exactly as a cold isolate does.
beforeEach(() => clearTenantMcpEras());

describe("plugin REST proxy routes", () => {
	it("returns schema-valid plugin inventory and reports a failed updates lookup", async () => {
		type RegisteredTool = {
			outputSchema?: { safeParse(value: unknown): { success: boolean } };
			call: (args: Record<string, unknown>) => Promise<{
				content: Array<{ text: string }>;
				structuredContent?: unknown;
			}>;
		};
		const tools = new Map<string, RegisteredTool>();
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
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
						return Response.json(
							{ error: "UPDATES_UNAVAILABLE" },
							{ status: 503 },
						);
					throw new Error(`Unexpected CMS route: ${path}`);
				},
			} as Fetcher,
		};
		registerCmsProxyTools(
			{
				registerTool: (
					name: string,
					definition: RegisteredTool,
					call: RegisteredTool["call"],
				) => tools.set(name, { ...definition, call }),
			} as any,
			ctx,
		);

		const list = await tools.get("plugin_list")!.call({ source: "registry" });
		expect(list.structuredContent).toMatchObject({
			items: [{ id: "registry:example" }],
			summary: { total: 1, bySource: { registry: 1 } },
		});
		expect(JSON.parse(list.content[0]!.text)).toEqual(list.structuredContent);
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
		expect(JSON.parse(status.content[0]!.text)).toEqual(
			status.structuredContent,
		);
		expect(
			tools
				.get("registry_status")!
				.outputSchema!.safeParse(status.structuredContent).success,
		).toBe(true);
	});

	it("summarizes Emdash 0.16 registry compatibility and artifact signals", () => {
		expect(
			pluginRegistrySignalSummary([
				{
					id: "registry:did/seo-helper",
					source: "registry",
					requires: { "env:emdash": ">=0.16.0" },
					artifacts: { icon: { url: "https://example.com/icon.png" } },
					sections: { security: "No network access." },
					sbom: { url: "https://example.com/sbom.json" },
					compatibility: { compatible: true },
				},
				{
					id: "registry:did/old-helper",
					source: "registry",
					envCompatibility: { ok: false, mismatches: ["env:astro"] },
				},
				{
					id: "config:local",
					source: "config",
					requires: { "env:emdash": ">=0.16.0" },
				},
			]),
		).toEqual({
			withRequires: 1,
			withArtifacts: 1,
			withProfileSections: 1,
			withSbom: 1,
			withCompatibilityWarnings: 1,
		});
	});

	it("preserves human permission denial for plugin management", async () => {
		const seen: Array<{
			cookie: string | null;
			authorization: string | null;
			internal: string | null;
		}> = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			forwardedAuth: "aaa.bbb.ccc",
			serviceApiKey: "ec_pat_secret",
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					seen.push({
						cookie: request.headers.get("cookie"),
						authorization: request.headers.get("authorization"),
						internal: request.headers.get("x-tedix-cms-internal-auth"),
					});
					return Response.json(
						{ error: { code: "FORBIDDEN" } },
						{ status: 403 },
					);
				},
			} as Fetcher,
		};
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

	it("verifies a signed registry release without installing it", async () => {
		let requestedPath = "";
		let requestedBody: unknown;
		const ctx: CmsProxyContext = {
			...baseContext,
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					requestedPath = new URL(request.url).pathname;
					requestedBody = await request.json();
					return Response.json({
						data: {
							verification: { profileCid: "profile", releaseCid: "release" },
						},
					});
				},
			} as Fetcher,
		};

		const result = await callCmsRest(ctx, "plugin_verify", {
			did: "did:plc:publisher",
			slug: "seo-helper",
			version: "1.2.3",
		});

		expect(result.isError).toBeUndefined();
		expect(requestedPath).toBe("/_emdash/api/admin/plugins/registry/verify");
		expect(requestedBody).toEqual({
			did: "did:plc:publisher",
			slug: "seo-helper",
			version: "1.2.3",
		});
	});

	it("forwards all native Emdash registry consent fields on install", async () => {
		let requestedPath = "";
		let requestedBody: unknown;
		const ctx: CmsProxyContext = {
			...baseContext,
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const url = new URL(request.url);
					requestedPath = url.pathname;
					requestedBody = await request.json();
					return Response.json({ data: { id: "registry:did/plugin" } });
				},
			} as Fetcher,
		};

		const result = await callCmsRest(ctx, "plugin_install", {
			did: "did:plc:publisher",
			slug: "seo-helper",
			version: "1.2.3",
			acknowledgedDeclaredAccess: { capabilities: ["routes"] },
			acknowledgedMcpTools: [],
			acknowledgedPublicRoutes: ["/contact"],
			acknowledgedProfileCid: "profile",
			acknowledgedReleaseCid: "release",
		});

		expect(result.isError).toBeUndefined();
		expect(requestedPath).toBe("/_emdash/api/admin/plugins/registry/install");
		expect(requestedBody).toEqual({
			did: "did:plc:publisher",
			slug: "seo-helper",
			version: "1.2.3",
			acknowledgedDeclaredAccess: { capabilities: ["routes"] },
			acknowledgedMcpTools: [],
			acknowledgedPublicRoutes: ["/contact"],
			acknowledgedProfileCid: "profile",
			acknowledgedReleaseCid: "release",
		});
	});

	it("routes registry plugin lifecycle calls through registry endpoints", async () => {
		const seen: Array<{ path: string; body: unknown }> = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const url = new URL(request.url);
					seen.push({ path: url.pathname, body: await request.json() });
					return Response.json({ data: { ok: true } });
				},
			} as Fetcher,
		};

		await callCmsRest(ctx, "plugin_update", {
			id: "registry:did/plugin",
			confirmCapabilityChanges: true,
		});
		await callCmsRest(ctx, "plugin_uninstall", {
			id: "registry:did/plugin",
			source: "registry",
			deleteData: false,
		});

		expect(seen).toEqual([
			{
				path: "/_emdash/api/admin/plugins/registry/registry%3Adid%2Fplugin/update",
				body: {
					confirmCapabilityChanges: true,
				},
			},
			{
				path: "/_emdash/api/admin/plugins/registry/registry%3Adid%2Fplugin/uninstall",
				body: {
					deleteData: false,
				},
			},
		]);
	});
});

describe("get_site_overview", () => {
	it("shows the authenticated site's bundle source", async () => {
		const boundSlugs: string[] = [];
		const ctx: CmsProxyContext = {
			...baseContext,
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
			cmsDispatch: {
				fetch: async (request: Request) =>
					Response.json({
						data: new URL(request.url).pathname.endsWith("/schema/collections")
							? { items: [] }
							: {},
					}),
			} as Fetcher,
		};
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
			const ctx: CmsProxyContext = {
				...baseContext,
				internalAuthToken: "internal_secret",
				cmsDispatch: {
					fetch: async (request: Request) => {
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
					},
				} as Fetcher,
			};
			const result = await getCmsSiteOverview(ctx, {
				includeMenus: false,
				includeTaxonomies: false,
				includePlugins: false,
				maxFieldsPerCollection: mode === "omitted" ? 0 : 1,
			});
			type OutputSchema = {
				safeParse(value: unknown): {
					success: boolean;
					error?: { issues: unknown[] };
				};
			};
			const tools = new Map<string, { outputSchema?: OutputSchema }>();
			const server = {
				registerTool: (
					name: string,
					definition: { outputSchema?: OutputSchema },
				) => tools.set(name, definition),
			};
			registerCmsProxyTools(server as any, ctx);
			const schemaResult = tools
				.get("get_site_overview")
				?.outputSchema?.safeParse(
					(result as typeof result & { structuredContent?: unknown })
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
	it("combines native MCP and REST reads without exposing credentials", async () => {
		const restPaths: string[] = [];
		const nativeCalls: Array<{ name: string; arguments: unknown }> = [];
		const nativePayloads: Record<string, unknown> = {
			schema_list_block_types: { items: [] },
			schema_list_collections: { items: [{ slug: "posts", fields: [] }] },
			settings_get: { title: "Test Blog" },
			menu_list: { items: [{ name: "primary" }] },
			taxonomy_list: { taxonomies: [{ name: "category" }] },
			content_list: {
				items: [{ id: "post_1", locale: "de", data: { title: "Hallo" } }],
			},
		};
		const ctx: CmsProxyContext = {
			...baseContext,
			serviceApiKey: "ec_pat_secret",
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const path = new URL(request.url).pathname;
					if (path !== "/_emdash/api/mcp") {
						restPaths.push(path);
						return Response.json({
							data: { items: [{ id: "config:seo", source: "config" }] },
						});
					}
					const body = (await request.json()) as Record<string, any>;
					const handshake = emdashMcpHandshake(body);
					if (handshake) return handshake;
					if (body.method === "tools/list")
						return Response.json({
							jsonrpc: "2.0",
							id: body.id,
							result: { tools: [] },
						});
					nativeCalls.push(body.params);
					const payload = nativePayloads[body.params.name];
					if (!payload) throw new Error(`Unexpected tool: ${body.params.name}`);
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							content: [{ type: "text", text: JSON.stringify(payload) }],
						},
					});
				},
			} as Fetcher,
		};

		const result = await getCmsSiteOverview(ctx, {
			locale: "de",
			includeRecentContent: true,
			recentLimit: 3,
		});

		expect(result.isError).toBeUndefined();
		const payload = JSON.parse(result.content[0]!.text);
		expect(result).toHaveProperty("structuredContent", payload);
		expect(payload).toMatchObject({
			authModes: ["pat", "internal"],
			settings: { title: "Test Blog" },
			collections: [{ slug: "posts", fieldCount: 0 }],
			menus: [{ name: "primary" }],
			taxonomies: [{ name: "category" }],
			plugins: { total: 1 },
			recentContent: { posts: [{ id: "post_1", title: "Hallo" }] },
		});
		expect(result.content[0]!.text).not.toContain(ctx.serviceApiKey);
		expect(result.content[0]!.text).not.toContain(ctx.internalAuthToken);
		expect(restPaths).toEqual(["/_emdash/api/admin/plugins"]);
		expect(nativeCalls).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: "menu_list",
					arguments: { locale: "de" },
				}),
				expect.objectContaining({
					name: "content_list",
					arguments: {
						collection: "posts",
						limit: 3,
						orderBy: "updatedAt",
						order: "desc",
						locale: "de",
					},
				}),
			]),
		);
	});

	it("exposes bounded signed draft previews through the tenant REST route", async () => {
		const tools = new Map<
			string,
			{
				inputSchema: { safeParse(value: unknown): { success: boolean } };
				outputSchema?: { safeParse(value: unknown): { success: boolean } };
				annotations?: { readOnlyHint?: boolean };
			}
		>();
		registerCmsProxyTools(
			{
				registerTool: (name: string, definition: any) =>
					tools.set(name, definition),
			} as any,
			baseContext,
		);
		const preview = tools.get("content_preview_url");
		expect(preview?.annotations?.readOnlyHint).not.toBe(true);
		expect(
			preview?.inputSchema.safeParse({
				collection: "pages",
				id: "home",
				expiresIn: "1h",
				pathPattern: "/de/",
			}).success,
		).toBe(true);
		expect(
			preview?.inputSchema.safeParse({
				collection: "pages",
				id: "home",
				expiresIn: "100w",
				pathPattern: "https://outside.example/",
			}).success,
		).toBe(false);

		for (const pathPattern of [
			undefined,
			"/posts/{id}",
			"/{locale}/{collection}/{id}",
			"/posts/concrete-slug",
		]) {
			expect(
				preview?.inputSchema.safeParse({
					collection: "posts",
					id: "entry-id",
					pathPattern,
				}).success,
			).toBe(true);
		}
		for (const pathPattern of [
			"/posts/{slug}",
			"/{year}/{slug}",
			"/posts/{id",
			"/posts/id}",
		]) {
			expect(
				preview?.inputSchema.safeParse({
					collection: "posts",
					id: "entry-id",
					pathPattern,
				}).success,
			).toBe(false);
		}

		const seen: Array<{
			method: string;
			path: string;
			auth: string | null;
			body: unknown;
		}> = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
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
				},
			} as Fetcher,
		};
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

	it("preserves the native content_get envelope without aliases", async () => {
		const ctx: CmsProxyContext = {
			...baseContext,
			// Internal auth (not a PAT) keeps this on the REST transport whose
			// envelope normalization this test covers.
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async () =>
					Response.json({
						success: true,
						data: {
							item: {
								id: "01KS7SG49CZ5JW4TKA07MR6VFX",
								slug: "gdpr-ai-automation",
								status: "draft",
							},
							_rev: "revision-token",
						},
					}),
			} as unknown as Fetcher,
		};

		const result = await callCmsRest(ctx, "content_get", {
			collection: "posts",
			id: "01KS7SG49CZ5JW4TKA07MR6VFX",
		});
		const structuredContent = (
			result as { structuredContent?: Record<string, unknown> }
		).structuredContent;

		expect(structuredContent).toMatchObject({
			data: {
				item: {
					id: "01KS7SG49CZ5JW4TKA07MR6VFX",
					slug: "gdpr-ai-automation",
					status: "draft",
				},
				_rev: "revision-token",
			},
		});
		expect(
			CMS_PROXY_CONTENT_SCHEMAS.content_get.output.safeParse(structuredContent)
				.success,
		).toBe(true);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining('"item"'),
		});
	});
});

describe("native Emdash search REST proxy routes", () => {
	it("does not switch to the service PAT after a human read fails", async () => {
		const seenAuth: string[] = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			forwardedAuth: "aaa.bbb.ccc",
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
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
			} as Fetcher,
		};

		const result = await callCmsRest(ctx, "content_list", {
			collection: "posts",
			limit: 1,
		});

		expect(result.isError).toBe(true);
		expect(seenAuth).toEqual(["DS=aaa.bbb.ccc"]);
	});

	it("does not replay a failed human write with internal authority", async () => {
		const seenAuth: string[] = [];
		let requestedBody: unknown;
		const ctx: CmsProxyContext = {
			...baseContext,
			forwardedAuth: "aaa.bbb.ccc",
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					seenAuth.push(
						request.headers.get("X-Tedix-CMS-Internal-Auth") ??
							request.headers.get("Cookie") ??
							"",
					);
					requestedBody = await request.json();
					if (request.headers.has("Cookie")) {
						throw new Error("simulated forwarded JWT write timeout");
					}
					return Response.json({ data: { id: "item_1" } });
				},
			} as Fetcher,
		};

		const result = await callCmsRest(ctx, "content_create", {
			collection: "posts",
			slug: "smoke",
			status: "draft",
			locale: "en",
			data: { title: "Smoke" },
			references: { related_posts: ["post_2"] },
		});

		expect(result.isError).toBe(true);
		expect(seenAuth).toEqual(["DS=aaa.bbb.ccc"]);
		expect(requestedBody).toEqual({
			data: { title: "Smoke" },
			locale: "en",
			slug: "smoke",
			status: "draft",
			translationOf: undefined,
			references: { related_posts: ["post_2"] },
		});
		expect(
			(result as { structuredContent?: unknown }).structuredContent,
		).toBeUndefined();
	});

	it("surfaces a successful create without an id as ambiguous", async () => {
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async () => Response.json({ success: true, data: {} }),
			} as unknown as Fetcher,
		};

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
			{
				_type: "block",
				_key: "paragraph",
				children: [{ _type: "span", text: "A".repeat(240), marks: [] }],
				markDefs: [],
				style: "normal",
			},
			{ ...hero, _key: "versioned-hero", _version: 2 },
			{ ...hero, _key: "active-hero" },
		];
		const image = {
			id: "media-required",
			provider: "local",
			alt: "Native image",
		};
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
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
				},
			} as Fetcher,
		};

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

	it("returns a native create failure without update or deletion", async () => {
		const methods: string[] = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					methods.push(request.method);
					return Response.json(
						{
							success: false,
							error: { code: "VALIDATION_ERROR", message: "Invalid image" },
						},
						{ status: 400 },
					);
				},
			} as Fetcher,
		};
		const result = await callCmsRest(ctx, "content_create", {
			collection: "posts",
			data: { title: "Long title".repeat(40), image: {} },
		});
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("VALIDATION_ERROR");
		expect(methods).toEqual(["POST"]);
	});

	it("passes content_list q through to the native content endpoint", async () => {
		let requestedPath = "";
		let requestedQuery = "";
		const ctx: CmsProxyContext = {
			...baseContext,
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const url = new URL(request.url);
					requestedPath = url.pathname;
					requestedQuery = url.searchParams.toString();
					return Response.json({ data: { items: [] } });
				},
			} as Fetcher,
		};

		const result = await callCmsRest(ctx, "content_list", {
			collection: "posts",
			q: "vorsorgevollmacht",
			status: "published",
			locale: "de",
			limit: 12,
			authorId: "user_author",
			dateField: "publishedAt",
			dateFrom: "2026-06-01",
			dateTo: "2026-06-30T23:59:59Z",
		});

		expect(result.isError).toBeUndefined();
		expect(requestedPath).toBe("/_emdash/api/content/posts");
		expect(requestedQuery).toBe(
			"q=vorsorgevollmacht&status=published&limit=12&locale=de&authorId=user_author&dateField=publishedAt&dateFrom=2026-06-01&dateTo=2026-06-30T23%3A59%3A59Z",
		);
	});

	it("falls back to content_list author IDs when native authors endpoint is not initialized", async () => {
		const requestedPaths: string[] = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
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
									id: "post_2",
									authorId: "user_author",
									bylines: [{ byline: { displayName: "Ignored duplicate" } }],
								},
								{
									id: "post_3",
									authorId: "user_editor",
									byline: {
										id: "byline_editor",
										displayName: "Editor",
										avatarMediaId: "media_editor",
									},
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
			} as Fetcher,
		};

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
				id: "user_editor",
				name: "Editor",
				email: null,
				avatarUrl: "/_emdash/api/media/file/media_editor",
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
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const url = new URL(request.url);
					paths.push(url.pathname + url.search);
					if (url.pathname.endsWith("/bylines/translated-row"))
						return Response.json({
							success: true,
							data: { id: "translated-row", translationGroup: "jordan-group" },
						});
					if (url.pathname.endsWith("/bylines/jordan-group"))
						return Response.json(
							{ error: { code: "NOT_FOUND" } },
							{ status: 404 },
						);
					return Response.json(page);
				},
			} as Fetcher,
		};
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
		const ctx = {
			...baseContext,
			internalAuthToken: "internal",
			cmsDispatch: {
				fetch: async (_request: Request) => {
					calls++;
					return Response.json(
						{ error: { code: "FORBIDDEN" } },
						{ status: 403 },
					);
				},
			} as Fetcher,
		};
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
			const ctx = {
				...baseContext,
				internalAuthToken: "internal",
				cmsDispatch: {
					fetch: async (request: Request) => {
						// Use the installed native write schema that previously stripped role.
						saved = contentUpdateBody.parse(await request.json());
						return Response.json({ success: true, data: saved });
					},
				} as Fetcher,
			};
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
		const ctx = {
			...baseContext,
			internalAuthToken: "internal",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const url = new URL(request.url);
					paths.push(url.pathname);
					expect(
						calendarQuery.parse(Object.fromEntries(url.searchParams)),
					).toEqual({
						from: "2026-10-01T00:00:00.000Z",
						to: "2026-11-01T00:00:00.000Z",
						limit: 2,
						cursor: "previous",
					});
					return Response.json(page);
				},
			} as Fetcher,
		};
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
		const denied = await callCmsRest(
			{
				...ctx,
				cmsDispatch: {
					fetch: async (_request: Request) =>
						Response.json(
							{
								error: {
									code: "FORBIDDEN",
									message: "content:read_drafts required",
								},
							},
							{ status: 403 },
						),
				} as Fetcher,
			},
			"list_calendar_entries",
			args,
		);
		expect(denied.isError).toBe(true);
		expect(denied.content[0]?.text).toContain("content:read_drafts");
	});

	it("uses native range validation for calendar discovery and direct calls", async () => {
		const definitions = new Map<string, any>();
		registerCmsProxyTools(
			{
				registerTool: (name: string, definition: any) =>
					definitions.set(name, definition),
			} as any,
			baseContext,
		);
		const calendar = definitions.get("list_calendar_entries");
		expect(calendar.annotations.readOnlyHint).toBe(true);
		const valid = { from: "2026-10-01T00:00:00Z", to: "2026-12-02T00:00:00Z" };
		expect(calendar.inputSchema.safeParse(valid).success).toBe(true);
		for (const args of [
			{ ...valid, to: "2026-12-03T00:00:00Z" },
			{ ...valid, to: valid.from },
			{ ...valid, from: "invalid" },
			{ ...valid, limit: 101 },
		]) {
			expect(calendar.inputSchema.safeParse(args).success).toBe(false);
			const result = await callCmsRest(
				{
					...baseContext,
					internalAuthToken: "internal",
					cmsDispatch: {
						fetch: async (_request: Request): Promise<Response> => {
							throw new Error("Invalid range must not fetch");
						},
					} as Fetcher,
				},
				"list_calendar_entries",
				args,
			);
			expect(result.isError).toBe(true);
		}
		const update = definitions.get("content_update").inputSchema;
		expect(
			update.safeParse({
				collection: "posts",
				id: "post",
				_rev: "1",
				bylines: [{ bylineId: "author", roleLabel: null }],
			}).success,
		).toBe(true);
		expect(
			update.safeParse({
				collection: "posts",
				id: "post",
				_rev: "1",
				bylines: [{ bylineId: "author", role: "Editor" }],
			}).success,
		).toBe(false);
	});

	it.each([
		{
			toolName: "content_delete",
			method: "DELETE",
			path: "/_emdash/api/content/posts/mein-beitrag",
			args: { collection: "posts", id: "mein-beitrag", locale: "de" },
		},
		{
			toolName: "content_publish",
			method: "POST",
			path: "/_emdash/api/content/posts/mein-beitrag/publish",
			args: {
				collection: "posts",
				id: "mein-beitrag",
				locale: "de",
				publishedAt: "2026-06-13T08:00:00Z",
				_rev: "rev_1",
			},
			body: { publishedAt: "2026-06-13T08:00:00Z", _rev: "rev_1" },
		},
		{
			toolName: "content_unpublish",
			method: "POST",
			path: "/_emdash/api/content/posts/mein-beitrag/unpublish",
			args: {
				collection: "posts",
				id: "mein-beitrag",
				locale: "de",
				_rev: "rev_1",
			},
			body: { _rev: "rev_1" },
		},
		{
			toolName: "content_schedule",
			method: "POST",
			path: "/_emdash/api/content/posts/mein-beitrag/schedule",
			args: {
				collection: "posts",
				id: "mein-beitrag",
				locale: "de",
				scheduledAt: "2026-06-14T08:00:00Z",
			},
			body: { scheduledAt: "2026-06-14T08:00:00Z" },
		},
		{
			toolName: "content_unschedule",
			method: "DELETE",
			path: "/_emdash/api/content/posts/mein-beitrag/schedule",
			args: { collection: "posts", id: "mein-beitrag", locale: "de" },
		},
		{
			toolName: "content_compare",
			method: "GET",
			path: "/_emdash/api/content/posts/mein-beitrag/compare",
			args: { collection: "posts", id: "mein-beitrag", locale: "de" },
		},
		{
			toolName: "content_discard_draft",
			method: "POST",
			path: "/_emdash/api/content/posts/mein-beitrag/discard-draft",
			args: {
				collection: "posts",
				id: "mein-beitrag",
				locale: "de",
				_rev: "rev_1",
			},
			body: { _rev: "rev_1" },
		},
	])(
		"passes locale through $toolName for slug-based content actions",
		async ({ toolName, method, path, args, body }) => {
			let requestedMethod = "";
			let requestedPath = "";
			let requestedQuery = "";
			let requestedBody: unknown;
			const ctx: CmsProxyContext = {
				...baseContext,
				serviceApiKey: "ec_pat_secret",
				cmsDispatch: {
					fetch: async (request: Request) => {
						const url = new URL(request.url);
						requestedMethod = request.method;
						requestedPath = url.pathname;
						requestedQuery = url.searchParams.toString();
						if (request.body) requestedBody = await request.json();
						return Response.json({ data: { id: "item_1" } });
					},
				} as Fetcher,
			};

			const result = await callCmsRest(ctx, toolName, args);

			expect(result.isError).toBeUndefined();
			expect(requestedMethod).toBe(method);
			expect(requestedPath).toBe(path);
			expect(requestedQuery).toBe("locale=de");
			expect(requestedBody).toEqual(body);
		},
	);

	it("forwards a REST publish revision without a timestamp and preserves a stale revision conflict", async () => {
		let calls = 0;
		let requestedBody: unknown;
		// The REST transport (no PAT). The native transport's stale-revision
		// conflict is proven against real Emdash in tenant-mcp-emdash.test.ts.
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					calls++;
					requestedBody = await request.json();
					return Response.json(
						{
							success: false,
							error: { code: "CONFLICT", message: "Revision has changed" },
						},
						{ status: 409 },
					);
				},
			} as Fetcher,
		};

		const result = await callCmsRest(ctx, "content_publish", {
			collection: "posts",
			id: "post_1",
			_rev: "rev_stale",
		});

		expect(requestedBody).toEqual({ _rev: "rev_stale" });
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("409");
		expect(result.content[0]?.text).toContain("CONFLICT");
		expect(result.content[0]?.text).toContain("Revision has changed");
		expect(calls).toBe(1);
	});
});

describe("byline schema REST proxy routes", () => {
	it("deletes a byline through the native admin route without a body", async () => {
		const seen: Array<{ method: string; path: string; body: boolean }> = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					seen.push({
						method: request.method,
						path: new URL(request.url).pathname,
						body: request.body !== null,
					});
					return Response.json({ success: true, data: { deleted: true } });
				},
			} as Fetcher,
		};
		const result = await callCmsRest(ctx, "byline_delete", {
			id: "author/one",
		});
		expect(result.isError).toBeUndefined();
		expect(seen).toEqual([
			{
				method: "DELETE",
				path: "/_emdash/api/admin/bylines/author%2Fone",
				body: false,
			},
		]);
	});

	it("forwards native Emdash 0.17 byline customFields on update", async () => {
		const seen: Array<{ method: string; path: string; body?: unknown }> = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const url = new URL(request.url);
					if (request.method === "GET") {
						seen.push({ method: request.method, path: url.pathname });
						return Response.json({
							data: {
								id: "byline_1",
								slug: "lena",
								displayName: "Dr. Lena Example",
								bio: "Bio",
								websiteUrl: null,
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
			} as Fetcher,
		};

		const result = await callCmsRest(ctx, "byline_update", {
			id: "byline_1",
			customFields: {
				linkedin_url: "https://www.linkedin.com/in/lena-example/",
				job_title: "Senior Editor",
			},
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
					bio: "Bio",
					websiteUrl: null,
					customFields: {
						linkedin_url: "https://www.linkedin.com/in/lena-example/",
						job_title: "Senior Editor",
					},
				},
			},
		]);
	});
});

describe("REST envelope + cold-start hardening", () => {
	it("retries a cold GET once and normalizes its bare-array list", async () => {
		const menus = [{ name: "main", locale: null, items: [] }];
		let calls = 0;
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal-token",
			cmsDispatch: {
				fetch: async (_request: Request) => {
					calls++;
					if (calls === 1) {
						throw Object.assign(new Error("The operation was aborted"), {
							name: "AbortError",
						});
					}
					return Response.json({ success: true, data: menus });
				},
			} as Fetcher,
		};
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
			const ctx: CmsProxyContext = {
				...baseContext,
				internalAuthToken: "internal-token",
				cmsDispatch: {
					fetch: async (request: Request) => {
						calls++;
						return await new Promise<Response>((_resolve, reject) => {
							request.signal.addEventListener("abort", () =>
								reject(new DOMException("Aborted", "AbortError")),
							);
						});
					},
				} as Fetcher,
			};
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
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal-token",
			cmsDispatch: {
				fetch: async (_request: Request) => {
					calls++;
					throw Object.assign(new Error("The operation was aborted"), {
						name: "AbortError",
					});
				},
			} as unknown as Fetcher,
		};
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
			const ctx: CmsProxyContext = {
				...baseContext,
				forwardedAuth: "aaa.bbb.ccc",
				serviceApiKey: "ec_pat_secret",
				internalAuthToken: "internal_secret",
				cmsDispatch: {
					fetch: async (request: Request) => {
						requests.push(request);
						return Response.json(
							status === 200
								? { success: true, data: { name: "primary", itemCount: 1 } }
								: { error: { code: "UNAUTHORIZED" } },
							{ status },
						);
					},
				} as Fetcher,
			};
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

	it("forwards to the native atomic menu_set_items when a service PAT exists", async () => {
		const calls: Array<{
			authorization: string | null;
			body: Record<string, any>;
			path: string;
		}> = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			forwardedAuth: undefined,
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const body = (await request.json()) as Record<string, any>;
					calls.push({
						authorization: request.headers.get("authorization"),
						body,
						path: new URL(request.url).pathname,
					});
					const handshake = emdashMcpHandshake(body);
					if (handshake) return handshake;
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							content: [
								{
									type: "text",
									text: JSON.stringify({ name: "primary", itemCount: 2 }),
								},
							],
						},
					});
				},
			} as Fetcher,
		};

		const result = await menuSetItems(ctx, {
			name: "primary",
			locale: "en",
			items: [
				{ label: "Home", type: "custom", customUrl: "/" },
				{ label: "Docs", type: "custom", customUrl: "/docs", parentIndex: 0 },
			],
		});

		expect(result.isError).toBeUndefined();
		expect(JSON.parse(result.content[0]?.text ?? "{}")).toEqual({
			success: true,
			data: { name: "primary", itemCount: 2 },
		});
		expect(calls.map((call) => call.body.method)).toEqual([
			...EMDASH_HANDSHAKE,
			"tools/call",
		]);
		expect(calls.every((call) => call.path === "/_emdash/api/mcp")).toBe(true);
		expect(
			calls.every((call) => call.authorization === "Bearer ec_pat_secret"),
		).toBe(true);
		expect(calls[3]?.body).toMatchObject({
			method: "tools/call",
			params: {
				name: "menu_set_items",
				arguments: {
					name: "primary",
					locale: "en",
					items: [
						{ label: "Home", type: "custom", customUrl: "/" },
						{
							label: "Docs",
							type: "custom",
							customUrl: "/docs",
							parentIndex: 0,
						},
					],
				},
			},
		});
	});

	it.each([400, 401])(
		"does not turn discovery or auth errors into decomposed menu writes (%s)",
		async (status) => {
			const paths: string[] = [];
			const ctx: CmsProxyContext = {
				...baseContext,
				serviceApiKey: "ec_pat_secret",
				cmsDispatch: {
					fetch: async (request: Request) => {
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
				} as Fetcher,
			};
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
		const ctx: CmsProxyContext = {
			...baseContext,
			serviceApiKey: "ec_pat_secret",
			internalAuthToken: "internal_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const path = new URL(request.url).pathname;
					const internal =
						request.headers.get("X-Tedix-CMS-Internal-Auth") ===
						"internal_secret";
					calls.push({ path, internal });
					if (!internal)
						return new Response("Not authenticated", { status: 401 });
					return Response.json({ success: true, data: { items: [] } });
				},
			} as Fetcher,
		};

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
	it("calls the native redirect and 404 endpoints with only the supplied fields", async () => {
		const requests: Array<{ method: string; path: string; body: unknown }> = [];
		const ctx: CmsProxyContext = {
			...baseContext,
			serviceApiKey: "ec_pat_secret",
			cmsDispatch: {
				fetch: async (request: Request) => {
					const url = new URL(request.url);
					requests.push({
						method: request.method,
						path: `${url.pathname}${url.search}`,
						body: request.body ? await request.json() : undefined,
					});
					return Response.json({ success: true, data: { items: [] } });
				},
			} as Fetcher,
		};

		for (const [tool, args] of [
			["list_redirects", { enabled: false, limit: 5 }],
			["create_redirect", { source: "/old", type: 410 }],
			["update_redirect", { id: "r/1", destination: "/new" }],
			["delete_redirect", { id: "r/1" }],
			["list_404_log", { search: "blog", cursor: "c1" }],
			["get_404_summary", { limit: 10 }],
		] as const) {
			expect((await callCmsRest(ctx, tool, args)).isError).toBeUndefined();
		}

		expect(requests).toEqual([
			{
				method: "GET",
				path: "/_emdash/api/redirects?enabled=false&limit=5",
				body: undefined,
			},
			{
				method: "POST",
				path: "/_emdash/api/redirects",
				body: { source: "/old", type: 410 },
			},
			{
				method: "PUT",
				path: "/_emdash/api/redirects/r%2F1",
				body: { destination: "/new" },
			},
			{
				method: "DELETE",
				path: "/_emdash/api/redirects/r%2F1",
				body: undefined,
			},
			{
				method: "GET",
				path: "/_emdash/api/redirects/404s?search=blog&cursor=c1",
				body: undefined,
			},
			{
				method: "GET",
				path: "/_emdash/api/redirects/404s/summary?limit=10",
				body: undefined,
			},
		]);
	});

	it("requires a destination for 3xx rules but not for 410", () => {
		const tools = new Map<
			string,
			{ inputSchema: { safeParse(value: unknown): { success: boolean } } }
		>();
		registerCmsProxyTools(
			{
				registerTool: (name: string, definition: any) =>
					tools.set(name, definition),
			} as any,
			baseContext,
		);
		const create = tools.get("create_redirect")!.inputSchema;
		expect(create.safeParse({ source: "/old" }).success).toBe(false);
		expect(create.safeParse({ source: "/old", type: 308 }).success).toBe(false);
		expect(
			create.safeParse({ source: "/old", destination: "/new" }).success,
		).toBe(true);
		expect(create.safeParse({ source: "/old", type: 410 }).success).toBe(true);
		expect(create.safeParse({ source: "/old", type: 303 }).success).toBe(false);
	});
});
