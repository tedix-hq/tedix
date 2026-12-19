import { beforeEach, describe, expect, it } from "vite-plus/test";
import { type CmsProxyContext } from "./cms-proxy-runtime";
import {
	callCmsFormsTool,
	completeExistingCmsSetup,
} from "./cms-proxy-admin-tools";
import { callCmsRest } from "./cms-proxy-rest";
import {
	callTenantMcpTool,
	clearTenantMcpEras,
	listTenantMcpTools,
	shouldForwardCmsRestToTenantMcp,
} from "./cms-proxy-tenant-mcp";
import { registerCmsProxyTools } from "./cms-proxy-tools";
import { encodeCmsHumanIdentity } from "./cms-human-auth";

import {
	baseContext,
	emdashMcpHandshake,
	EMDASH_HANDSHAKE,
} from "./__tests__/cms-proxy-fixtures";

// Load installed upstream source during collection, outside the permission test's deadline.
const { dispatchPluginApiRequest } = await import(
	new URL(
		"../../templates/tedix/node_modules/emdash/src/plugins/http-route-dispatch.ts",
		import.meta.url,
	).href
);
const { default: forms } = await import(
	new URL(
		"../../templates/tedix/node_modules/@emdash-cms/plugin-forms/src/index.ts",
		import.meta.url,
	).href
);

// Each test starts without a remembered tenant MCP era, so the first native
// call pays the discover probe exactly as a cold isolate does.
beforeEach(() => clearTenantMcpEras());

type ToolCall = { name: string; arguments: Record<string, unknown> };
type McpBody = Record<string, any>;

const PAT = "ec_pat_secret";
const post = { collection: "posts", id: "post_1" };

const dispatch = (fetch: (request: Request) => Promise<Response>) =>
	({ fetch }) as unknown as Fetcher;

const patContext = (
	cmsDispatch: Fetcher,
	extra: Partial<CmsProxyContext> = {},
): CmsProxyContext => ({
	...baseContext,
	serviceApiKey: PAT,
	cmsDispatch,
	...extra,
});

const rpcResult = (id: unknown, result: unknown) =>
	Response.json({ jsonrpc: "2.0", id, result });

/** A dispatch that must never be reached; `calls` counts any request. */
const countingDispatch = () => {
	const counter = {
		calls: 0,
		dispatch: dispatch(async () => {
			counter.calls++;
			return Response.json({});
		}),
	};
	return counter;
};

const registeredTools = (ctx: CmsProxyContext) => {
	const tools = new Map<
		string,
		{ definition: any; handler: (args: any) => Promise<any> }
	>();
	registerCmsProxyTools(
		{
			registerTool: (name: string, definition: any, handler: any) =>
				tools.set(name, { definition, handler }),
		} as any,
		ctx,
	);
	return tools;
};

const humanIdentity = (role: 40 | 50) => ({
	siteId: "site-one",
	slug: "tedix",
	bundleEtag: "bundle-one",
	tenantId: "tenant-one",
	subject: "human-one",
	email: "human@example.com",
	name: "Human",
	role,
});

describe("generic native tenant MCP dispatch", () => {
	/** Fake tenant MCP endpoint: answers discovery, records tools/call. */
	const tenantMcpDispatch = (
		respond: (name: string, args: Record<string, unknown>) => unknown,
		calls: ToolCall[],
		requests?: Array<{
			path: string;
			authorization: string | null;
			protocolVersion: string | null;
		}>,
	) =>
		dispatch(async (request) => {
			const body = (await request.json()) as McpBody;
			requests?.push({
				path: new URL(request.url).pathname,
				authorization: request.headers.get("authorization"),
				protocolVersion: request.headers.get("mcp-protocol-version"),
			});
			const handshake = emdashMcpHandshake(body);
			if (handshake) return handshake;
			calls.push({
				name: body.params?.name,
				arguments: body.params?.arguments,
			});
			const data = respond(body.params?.name, body.params?.arguments ?? {});
			return rpcResult(body.id, {
				content: [{ type: "text", text: JSON.stringify(data) }],
			});
		});

	it("forwards taxonomy definition and term locale fields to native MCP under a service PAT", async () => {
		const calls: ToolCall[] = [];
		const ctx = patContext(
			tenantMcpDispatch(() => ({ taxonomy: { id: "x" } }), calls),
		);
		const expected: ToolCall[] = [
			{
				name: "taxonomy_create",
				arguments: {
					name: "topics",
					label: "Themen",
					locale: "de",
					translationOf: "definition_en",
				},
			},
			{
				name: "taxonomy_create_term",
				arguments: {
					taxonomy: "topics",
					label: "Klima",
					locale: "de",
					translationOf: "term_en",
				},
			},
			{
				name: "taxonomy_update_term",
				arguments: {
					taxonomy: "topics",
					termSlug: "climate",
					locale: "de",
					label: "Klima",
				},
			},
			{
				name: "taxonomy_delete_term",
				arguments: { taxonomy: "topics", termSlug: "climate", locale: "de" },
			},
		];
		for (const call of expected)
			await callCmsRest(ctx, call.name, call.arguments);
		expect(calls).toEqual(expected);
	});

	it("gates native forwarding on mapping, PAT, human JWT, and REST-only args", () => {
		const pat: CmsProxyContext = { ...baseContext, serviceApiKey: PAT };
		const rev = { ...post, _rev: "rev_1" };
		const cases: Array<
			[string, Record<string, unknown>, boolean, CmsProxyContext?]
		> = [
			["content_get", post, true],
			["content_unpublish", post, false],
			// The native tool requires _rev; the optional-_rev REST contract keeps the call.
			["content_publish", post, false],
			["content_publish", rev, true],
			["content_update", { ...post, data: { title: "x" } }, false],
			["content_update", { ...rev, data: { title: "x" } }, true],
			["content_update", { ...rev, status: "draft" }, false],
			["content_update", { ...rev, references: {} }, false],
			// Locale-scoped slug lookups and REST-only collection settings stay REST.
			["content_delete", { ...post, id: "mein-beitrag", locale: "de" }, false],
			[
				"schema_update_collection",
				{ slug: "pages", admin: { quickCreate: false } },
				false,
			],
			["schema_update_collection", { slug: "pages", label: "Seiten" }, true],
			["content_get", post, false, { ...baseContext, internalAuthToken: "x" }],
			// A forwarded human JWT keeps per-user Descope attribution on REST.
			["content_get", post, false, { ...pat, forwardedAuth: "aaa.bbb.ccc" }],
			// Filters the native tool cannot express stay on REST.
			["content_list", { collection: "posts", q: "vorsorge" }, false],
			["content_list", { collection: "posts", status: "published" }, true],
		];
		for (const [tool, args, native, ctx = pat] of cases)
			expect(
				shouldForwardCmsRestToTenantMcp(ctx, tool, args),
				`${tool} ${JSON.stringify(args)}`,
			).toBe(native);
	});

	it("forwards a mapped tool natively with the PAT and re-wraps the REST envelope", async () => {
		const calls: ToolCall[] = [];
		const requests: Array<{
			path: string;
			authorization: string | null;
			protocolVersion: string | null;
		}> = [];
		const data = {
			item: { id: "post_1", slug: "hello", status: "draft" },
			_rev: "rev_1",
		};
		const ctx = patContext(tenantMcpDispatch(() => data, calls, requests));

		const result = await callCmsRest(ctx, "content_get", {
			...post,
			locale: "de",
			unknownExtra: "dropped",
		});

		expect(result.isError).toBeUndefined();
		expect(
			requests.every(
				(request) =>
					request.path === "/_emdash/api/mcp" &&
					request.authorization === `Bearer ${PAT}`,
			),
		).toBe(true);
		// 2026 probe, then the 2025 handshake and call on the negotiated revision.
		expect(requests.map((request) => request.protocolVersion)).toEqual([
			"2026-07-28",
			null,
			"2025-11-25",
			"2025-11-25",
		]);
		expect(calls).toEqual([
			{ name: "content_get", arguments: { ...post, locale: "de" } },
		]);
		// Same envelope the REST transport emits: { success, data } text plus the
		// normalized get-one structuredContent.
		expect(JSON.parse(result.content[0]?.text ?? "{}")).toEqual({
			success: true,
			data,
		});
		expect(
			(result as { structuredContent?: unknown }).structuredContent,
		).toMatchObject({ data });
	});

	it("calls a 2026 tenant endpoint sessionlessly and remembers the modern era", async () => {
		const requests: Array<{
			method: string;
			protocolVersion: string | null;
			mcpMethod: string | null;
		}> = [];
		const ctx = patContext(
			dispatch(async (request) => {
				const body = (await request.json()) as McpBody;
				requests.push({
					method: body.method,
					protocolVersion: request.headers.get("mcp-protocol-version"),
					mcpMethod: request.headers.get("mcp-method"),
				});
				if (body.method === "server/discover") {
					return rpcResult(body.id, {
						resultType: "complete",
						supportedVersions: ["2026-07-28"],
						capabilities: { tools: {} },
						_meta: {
							"io.modelcontextprotocol/serverInfo": {
								name: "emdash",
								version: "2.0.0",
							},
						},
					});
				}
				if (body.method !== "tools/call") {
					throw new Error(`unexpected method ${body.method}`);
				}
				return rpcResult(body.id, {
					resultType: "complete",
					content: [{ type: "text", text: body.params.name }],
				});
			}),
		);

		const first = await callTenantMcpTool(ctx, "content_get", { id: "a" });
		const second = await callTenantMcpTool(ctx, "content_list", {});

		expect(first.content[0]?.text).toBe("content_get");
		expect(second.content[0]?.text).toBe("content_list");
		expect(requests).toEqual(
			["server/discover", "tools/call", "tools/call"].map((method) => ({
				method,
				protocolVersion: "2026-07-28",
				mcpMethod: method,
			})),
		);
	});

	it("fails closed when the tenant offers only unsupported 2026+ revisions", async () => {
		let requests = 0;
		const ctx = patContext(
			dispatch(async (request) => {
				requests += 1;
				const body = (await request.json()) as { id: unknown };
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					error: {
						code: -32022,
						message: "Unsupported protocol version",
						data: { supported: ["2099-01-01"], requested: "2026-07-28" },
					},
				});
			}),
		);
		const result = await callTenantMcpTool(ctx, "content_get", post);

		expect(requests).toBe(1);
		expect(result).toMatchObject({ isError: true });
		expect(result.content[0]?.text).toContain("CMS_MCP_PROTOCOL_UNSUPPORTED");
	});

	it("forgets a remembered era when its handshake fails, then re-probes", async () => {
		const methods: string[] = [];
		let rejectInitialize = false;
		const ctx = patContext(
			dispatch(async (request) => {
				const body = (await request.json()) as McpBody;
				methods.push(body.method);
				if (rejectInitialize && body.method === "initialize") {
					return new Response("Not authenticated", { status: 401 });
				}
				return (
					emdashMcpHandshake(body) ??
					rpcResult(body.id, {
						content: [{ type: "text", text: "ok" }],
						_meta: { credentialFailureBeforeDispatch: true },
					})
				);
			}),
		);

		const first = await callTenantMcpTool(ctx, "content_get", {});
		expect(first.isError).toBeUndefined();
		expect(first._meta?.credentialFailureBeforeDispatch).toBeUndefined();
		rejectInitialize = true;
		const failed = await callTenantMcpTool(ctx, "content_get", {});
		expect(failed._meta?.credentialFailureBeforeDispatch).toBe(true);
		expect(failed.content[0]?.text).toMatch(
			/^\[CMS_MCP_DISCOVERY_FAILED\] Tenant MCP discovery failed \(401\)/,
		);
		rejectInitialize = false;
		await callTenantMcpTool(ctx, "content_get", {});

		expect(methods).toEqual([
			...EMDASH_HANDSHAKE,
			"tools/call",
			// Remembered legacy era: no probe; initialize is refused.
			"initialize",
			// Verdict evicted: the next call probes again.
			...EMDASH_HANDSHAKE,
			"tools/call",
		]);
	});

	it("keeps the same tool on REST when no PAT exists", async () => {
		const seen: Array<{ method: string; path: string; auth: string | null }> =
			[];
		const ctx: CmsProxyContext = {
			...baseContext,
			internalAuthToken: "internal_secret",
			cmsDispatch: dispatch(async (request) => {
				seen.push({
					method: request.method,
					path: new URL(request.url).pathname,
					auth: request.headers.get("x-tedix-cms-internal-auth"),
				});
				return Response.json({
					success: true,
					data: { item: { id: "post_1" }, _rev: "rev_1" },
				});
			}),
		};

		const result = await callCmsRest(ctx, "content_get", post);

		expect(result.isError).toBeUndefined();
		expect(seen).toEqual([
			{
				method: "GET",
				path: "/_emdash/api/content/posts/post_1",
				auth: "internal_secret",
			},
		]);
	});

	it("keeps a human session on REST for attribution even when the PAT is provisioned", async () => {
		const seen: Array<{ path: string; cookie: string | null }> = [];
		const ctx = patContext(
			dispatch(async (request) => {
				seen.push({
					path: new URL(request.url).pathname,
					cookie: request.headers.get("cookie"),
				});
				return Response.json({ success: true, data: { items: [] } });
			}),
			{ forwardedAuth: "aaa.bbb.ccc" },
		);

		const result = await callCmsRest(ctx, "byline_list", { limit: 5 });

		expect(result.isError).toBeUndefined();
		expect(seen).toEqual([
			{ path: "/_emdash/api/admin/bylines", cookie: "DS=aaa.bbb.ccc" },
		]);
	});

	it("sends REST-kept calls with the PAT bearer and their REST-only filters", async () => {
		const seen: Array<{ method: string; url: string; auth: string | null }> =
			[];
		const ctx = patContext(
			dispatch(async (request) => {
				const url = new URL(request.url);
				seen.push({
					method: request.method,
					url: `${url.pathname}${url.search}`,
					auth: request.headers.get("authorization"),
				});
				return Response.json({ success: true, data: { items: [] } });
			}),
		);

		const published = await callCmsRest(ctx, "content_publish", post);
		const listed = await callCmsRest(ctx, "content_list", {
			collection: "posts",
			q: "vorsorge",
			limit: 5,
		});

		expect(published.isError).toBeUndefined();
		expect(listed.isError).toBeUndefined();
		expect(seen).toEqual([
			{
				method: "POST",
				url: "/_emdash/api/content/posts/post_1/publish",
				auth: `Bearer ${PAT}`,
			},
			{
				method: "GET",
				url: "/_emdash/api/content/posts?q=vorsorge&limit=5",
				auth: `Bearer ${PAT}`,
			},
		]);
	});

	it("projects a native list payload into the REST list envelope", async () => {
		const calls: ToolCall[] = [];
		const data = {
			items: [{ id: "post_1", slug: "hello", status: "published" }],
			nextCursor: "cursor_2",
		};
		const ctx = patContext(tenantMcpDispatch(() => data, calls));
		const args = { collection: "posts", status: "published", limit: 1 };

		const result = await callCmsRest(ctx, "content_list", args);

		expect(result.isError).toBeUndefined();
		expect(calls).toEqual([{ name: "content_list", arguments: args }]);
		const parsed = JSON.parse(result.content[0]?.text ?? "{}");
		expect(parsed).toEqual({ success: true, data });
		expect(
			(result as { structuredContent?: unknown }).structuredContent,
		).toEqual(parsed);
	});

	it("propagates native tool errors without falling back to REST", async () => {
		const restPaths: string[] = [];
		const ctx = patContext(
			dispatch(async (request) => {
				const url = new URL(request.url);
				if (url.pathname === "/_emdash/api/mcp") {
					const body = (await request.json()) as McpBody;
					return (
						emdashMcpHandshake(body) ??
						rpcResult(body.id, {
							content: [
								{ type: "text", text: "[NOT_FOUND] Content item not found: x" },
							],
							isError: true,
						})
					);
				}
				restPaths.push(url.pathname);
				return Response.json({ success: true, data: {} });
			}),
		);

		const result = await callCmsRest(ctx, "content_get", {
			collection: "posts",
			id: "x",
		});

		expect(result).toMatchObject({ isError: true });
		expect(result.content[0]?.text).toBe(
			"[NOT_FOUND] Content item not found: x",
		);
		expect(restPaths).toEqual([]);
	});
});

it("uses native tools once after released Emdash SDK negotiation", async () => {
	const methods: string[] = [];
	const ctx = patContext(
		dispatch(async (request) => {
			expect(request.headers.get("authorization")).toBe(`Bearer ${PAT}`);
			const body = (await request.json()) as McpBody;
			methods.push(body.method);
			if (body.method === "server/discover")
				return new Response(
					"Unsupported protocol version: 2026-07-28 (supported versions: 2025-11-25)",
					{ status: 400 },
				);
			if (body.method === "initialize")
				return rpcResult(body.id, {
					protocolVersion: "2025-11-25",
					capabilities: { tools: {} },
					serverInfo: { name: "Emdash", version: "0.38.0" },
				});
			if (body.method === "notifications/initialized")
				return new Response(null, { status: 202 });
			if (body.method === "tools/call")
				return rpcResult(body.id, {
					content: [{ type: "text", text: "native result" }],
				});
			throw Error("unexpected method " + body.method);
		}),
	);
	const r = await callTenantMcpTool(ctx, "media_upload", {
		filename: "cover.png",
		url: "https://example.com/cover.png",
	});
	expect(r.content[0]?.text).toBe("native result");
	expect(methods).toEqual([...EMDASH_HANDSHAKE, "tools/call"]);
});

it("preserves native REST error codes and lock details for agents", async () => {
	const ctx: CmsProxyContext = {
		...baseContext,
		internalAuthToken: "internal",
		cmsDispatch: dispatch(async () =>
			Response.json(
				{
					success: false,
					error: {
						code: "ENTRY_LOCKED",
						message: "Ada is holding this entry",
						details: { holder: "Ada" },
					},
				},
				{ status: 409 },
			),
		),
	};
	const result = await callCmsRest(ctx, "content_update", {
		collection: "pages",
		id: "home",
		_rev: "read-revision",
		data: { title: "Edit" },
	});
	expect(result.isError).toBe(true);
	expect(result._meta).toEqual({
		code: "ENTRY_LOCKED",
		details: { holder: "Ada" },
	});
});

describe("native tenant tool metadata", () => {
	it("returns installed metadata through the shared negotiated tenant session", async () => {
		const methods: string[] = [];
		const tools = [
			{
				name: "content_update",
				inputSchema: { type: "object", required: ["_rev"] },
				annotations: { destructiveHint: false },
			},
		];
		const ctx = patContext(
			dispatch(async (request) => {
				expect(request.headers.get("authorization")).toBe(`Bearer ${PAT}`);
				const body = (await request.json()) as McpBody;
				methods.push(body.method);
				return emdashMcpHandshake(body) ?? rpcResult(body.id, { tools });
			}),
		);
		const result = await listTenantMcpTools(ctx);
		expect(result.isError).toBeUndefined();
		expect(JSON.parse(result.content[0]!.text)).toEqual({ tools });
		expect(
			(result as { structuredContent?: unknown }).structuredContent,
		).toEqual({ tools });
		expect(methods).toEqual([...EMDASH_HANDSHAKE, "tools/list"]);
	});
	it.each([{ humanAuthRequired: true }, { forwardedAuth: "aaa.bbb.ccc" }])(
		"does not borrow the service PAT for a human metadata read",
		async (human) => {
			const counter = countingDispatch();
			const result = await listTenantMcpTools(
				patContext(counter.dispatch, human),
			);
			expect(result._meta?.code).toBe("CMS_MCP_HUMAN_METADATA_UNAVAILABLE");
			expect(counter.calls).toBe(0);
		},
	);
});

describe("Fixed native Forms forwarding", () => {
	const identity = humanIdentity(40);
	it("retains human assertions and propagates native REST permission failures without PAT or retry", async () => {
		let calls = 0;
		const ctx: CmsProxyContext = {
			...baseContext,
			mediaMaintenanceAuthorized: true,
			humanAuthRequired: true,
			humanIdentity: identity,
			internalAuthToken: "trusted",
			serviceApiKey: "ec_pat_must_not_be_used",
			cmsDispatch: dispatch(async (request) => {
				calls++;
				expect(request.headers.get("authorization")).toBeNull();
				expect(request.headers.get("X-Tedix-CMS-Forwarded-User-Auth")).toBe(
					"trusted",
				);
				expect(request.headers.get("X-Tedix-CMS-Human-Identity")).toBeTruthy();
				expect(request.method).toBe("POST");
				expect(new URL(request.url).pathname).toBe(
					"/_emdash/api/plugins/emdash-forms/submissions/list",
				);
				expect(await request.json()).toEqual({ formId: "form-one", limit: 20 });
				return Response.json(
					{
						success: false,
						error: { code: "FORBIDDEN", message: "Native permission denied" },
					},
					{ status: 403 },
				);
			}),
		};
		const result = await callCmsFormsTool(ctx, "list_form_submissions", {
			formId: "form-one",
			limit: 20,
		});
		expect(calls).toBe(1);
		expect(result.isError).toBe(true);
		expect(result._meta?.code).toBe("FORBIDDEN");
	});
	it("refuses arbitrary names, missing authority and missing human assertions before dispatch", async () => {
		const counter = countingDispatch();
		const ctx = patContext(counter.dispatch, {
			serviceApiKey: "ec_pat_service",
		});
		const authorized = { ...ctx, mediaMaintenanceAuthorized: true };
		for (const [context, tool] of [
			[authorized, "content_publish"],
			[ctx, "list_forms"],
			[{ ...authorized, humanAuthRequired: true }, "list_forms"],
		] as const)
			expect((await callCmsFormsTool(context, tool, {})).isError).toBe(true);
		expect(counter.calls).toBe(0);
	});
	it("registers fixed operations and sends narrow consent PUT under human authority", async () => {
		const requests: Request[] = [];
		const tools = registeredTools({
			...baseContext,
			humanAuthRequired: true,
			humanIdentity: identity,
			internalAuthToken: "trusted",
			serviceApiKey: "ec_pat_unused",
			mediaMaintenanceAuthorized: true,
			cmsDispatch: dispatch(async (request) => {
				requests.push(request);
				return Response.json({
					success: true,
					data: { enabled: true, tools: [] },
				});
			}),
		});
		for (const name of [
			"list_forms",
			"list_form_submissions",
			"get_form_submission",
		])
			expect(tools.get(name)!.definition.annotations.readOnlyHint).toBe(true);
		for (const name of [
			"import_form_submissions",
			"delete_migrated_leads",
			"list_legacy_leads",
			"call_native_plugin_tool",
		])
			expect(tools.has(name)).toBe(false);
		const setPluginMcp = tools.get("set_plugin_mcp")!;
		expect(
			setPluginMcp.definition.inputSchema.safeParse({
				id: "arbitrary-plugin",
				enabled: true,
			}).success,
		).toBe(false);
		await setPluginMcp.handler({ id: "emdash-forms", enabled: true });
		expect(requests).toHaveLength(1);
		expect(requests[0]!.method).toBe("PUT");
		expect(new URL(requests[0]!.url).pathname).toBe(
			"/_emdash/api/admin/plugins/emdash-forms/mcp",
		);
		expect(requests[0]!.headers.get("authorization")).toBeNull();
		expect(await requests[0]!.json()).toEqual({ enabled: true });
	});
});

it("enforces installed native Forms permissions and token scopes before handler execution", async () => {
	const plugin = forms();
	let dispatched = 0;
	const runtime = {
		getPluginRouteMeta: (_id: string, path: string) =>
			plugin.routes[path.replace(/^\//, "")],
		handlePluginApiRoute: async (...args: any[]) => {
			dispatched++;
			expect(args[4].id).toBe("human-admin");
			return { success: true, data: { items: [] } };
		},
	};
	const request = new Request(
		"https://tedix.cms.tedix.dev/_emdash/api/plugins/emdash-forms/forms/list",
		{ method: "POST", headers: { "X-EmDash-Request": "1" }, body: "{}" },
	);
	const ctx = {
		runtime,
		pluginId: "emdash-forms",
		path: "/forms/list",
		request,
	};
	for (const role of [10, 40]) {
		const response = await dispatchPluginApiRequest({
			...ctx,
			user: { id: "human-viewer", role },
		});
		expect(response.status).toBe(403);
		expect((await response.json()).error.code).toBe("FORBIDDEN");
	}
	const denied = await dispatchPluginApiRequest({
		...ctx,
		user: { id: "service", role: 50 },
		tokenScopes: ["content:read"],
	});
	expect(denied.status).toBe(403);
	expect(dispatched).toBe(0);
	const allowed = await dispatchPluginApiRequest({
		...ctx,
		user: { id: "human-admin", role: 50 },
	});
	expect(allowed.status).toBe(200);
	expect(dispatched).toBe(1);
});

describe("Native existing-site onboarding forwarding", () => {
	it("registers one empty-input REST operation and preserves the human administrator", async () => {
		const identity = humanIdentity(50);
		let calls = 0;
		const tools = registeredTools({
			...baseContext,
			mediaMaintenanceAuthorized: true,
			humanAuthRequired: true,
			humanIdentity: identity,
			internalAuthToken: "trusted",
			serviceApiKey: "ec_pat_never_used",
			cmsDispatch: dispatch(async (request) => {
				calls++;
				expect(request.headers.get("authorization")).toBeNull();
				expect(request.headers.get("X-Tedix-CMS-Forwarded-User-Auth")).toBe(
					"trusted",
				);
				expect(request.headers.get("X-Tedix-CMS-Human-Identity")).toBe(
					encodeCmsHumanIdentity(identity),
				);
				expect(request.method).toBe("POST");
				expect(new URL(request.url).pathname).toBe(
					"/_emdash/api/tedix/complete-existing-setup",
				);
				expect(await request.json()).toEqual({});
				return Response.json({
					success: true,
					data: { setupComplete: true, alreadyComplete: false },
				});
			}),
		});
		const operation = tools.get("complete_existing_setup")!;
		expect(operation.definition.annotations.idempotentHint).toBe(true);
		const result = await operation.handler({});
		expect(result.structuredContent).toEqual({
			success: true,
			data: { setupComplete: true, alreadyComplete: false },
		});
		expect(calls).toBe(1);
	});
	it("denies missing platform authority or human identity without dispatch or PAT fallback", async () => {
		const counter = countingDispatch();
		const ctx = patContext(counter.dispatch, {
			serviceApiKey: "ec_pat_must_not_be_used",
			internalAuthToken: "trusted",
		});
		expect((await completeExistingCmsSetup(ctx)).isError).toBe(true);
		expect(
			(
				await completeExistingCmsSetup({
					...ctx,
					mediaMaintenanceAuthorized: true,
					humanAuthRequired: true,
				})
			).isError,
		).toBe(true);
		expect(counter.calls).toBe(0);
	});
	it("preserves native administrator permission failure without retry", async () => {
		let calls = 0;
		const ctx: CmsProxyContext = {
			...baseContext,
			mediaMaintenanceAuthorized: true,
			forwardedAuth: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJlZGl0b3IifQ.sig",
			cmsDispatch: dispatch(async () => {
				calls++;
				return Response.json(
					{
						success: false,
						error: {
							code: "FORBIDDEN",
							message: "Site administrator required",
						},
					},
					{ status: 403 },
				);
			}),
		};
		const result = await completeExistingCmsSetup(ctx);
		expect(result.isError).toBe(true);
		expect(result._meta?.code).toBe("FORBIDDEN");
		expect(calls).toBe(1);
	});
});

it("exposes only a boolean restore lock override and forwards it only when explicitly true", async () => {
	const schema =
		registeredTools(baseContext).get("revision_restore")!.definition
			.inputSchema;
	expect(schema.safeParse({ revisionId: "revision" }).success).toBe(true);
	expect(
		schema.safeParse({ revisionId: "revision", overrideLock: true }).success,
	).toBe(true);
	expect(
		schema.safeParse({ revisionId: "revision", overrideLock: "true" }).success,
	).toBe(false);
	const bodies: unknown[] = [];
	const ctx: CmsProxyContext = {
		...baseContext,
		forwardedAuth: "aaa.bbb.ccc",
		cmsDispatch: dispatch(async (request) => {
			expect(new URL(request.url).pathname).toBe(
				"/_emdash/api/revisions/revision/restore",
			);
			bodies.push(await request.json());
			return Response.json({ success: true, data: {} });
		}),
	};
	for (const overrideLock of [undefined, false, true])
		await callCmsRest(ctx, "revision_restore", {
			revisionId: "revision",
			overrideLock,
		});
	expect(bodies).toEqual([{}, {}, { overrideLock: true }]);
});
