import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDialect } from "emdash/db/sqlite";
import {
	GET as mcpGet,
	POST as mcpPost,
} from "../../templates/tedix/node_modules/emdash/dist/astro/routes/api/mcp.mjs";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { type CmsProxyContext, type ToolResult } from "./cms-proxy-runtime";
import { callCmsRest } from "./cms-proxy-rest";
import { callTenantMcpTool } from "./cms-proxy-tenant-mcp";
import { clearTenantMcpEras } from "./cms-proxy-tenant-mcp-era";

vi.mock("virtual:emdash/build", () => ({ devServer: false }));
vi.mock("virtual:emdash/config", () => ({ default: {} }));
// The released auth middleware's Astro/virtual imports. Bearer (PAT) auth, the
// only mode exercised here, never reaches the external `authenticate` hook.
vi.mock("astro:middleware", () => ({
	defineMiddleware: (handler: unknown) => handler,
}));
vi.mock("virtual:emdash/auth", () => ({
	authenticate: () => {
		throw new Error("external auth is not exercised");
	},
}));
vi.mock("virtual:emdash/seed", () => ({
	seed: {
		version: "1",
		settings: {},
		collections: [
			{
				slug: "pages",
				label: "Pages",
				supports: ["drafts", "revisions", "scheduling"],
				fields: [{ slug: "title", label: "Title", type: "string" }],
			},
		],
	},
	userSeed: null,
}));

// The compiled runtime and MCP route shipped in the tenant starter: the route
// serves MCP through the official 2025-era SDK
// WebStandardStreamableHTTPServerTransport, exactly as deployed.
// @ts-expect-error Emdash does not publish declarations for its internal chunk.
import { n as TedixEmDashRuntime } from "../../templates/tedix/node_modules/emdash/dist/emdash-runtime-DIoG4i59.mjs";
// @ts-expect-error Emdash does not publish declarations for its internal chunk.
import { r as handleEntryLockAcquire } from "../../templates/tedix/node_modules/emdash/dist/entry-lock-DBu3E_mz.mjs";
// @ts-expect-error Emdash does not publish declarations for its internal chunk.
import { n as handleApiTokenCreate } from "../../templates/tedix/node_modules/emdash/dist/api-tokens-DabbhhyQ.mjs";
import { onRequest as authMiddleware } from "../../templates/tedix/node_modules/emdash/dist/astro/middleware/auth.mjs";
import * as bylinesRoute from "../../templates/tedix/node_modules/emdash/dist/astro/routes/api/admin/bylines/index.mjs";
import * as bylineRoute from "../../templates/tedix/node_modules/emdash/dist/astro/routes/api/admin/bylines/_id_/index.mjs";
import * as bylineTranslationsRoute from "../../templates/tedix/node_modules/emdash/dist/astro/routes/api/admin/bylines/_id_/translations.mjs";

type Runtime = InstanceType<typeof TedixEmDashRuntime>;
type RouteModule = Record<string, unknown>;

const ROLE_SUBSCRIBER = 10;
const ROLE_ADMIN = 50;

let runtimeCount = 0;
let runtime: Runtime;
let testDir: string | undefined;

beforeEach(async () => {
	clearTenantMcpEras();
	testDir = await mkdtemp(join(tmpdir(), "tedix-tenant-mcp-"));
	const url = `file:${join(testDir, "site.db")}`;
	// Emdash caches the database per entrypoint; a destroyed one must not be
	// reused by the next test.
	runtimeCount++;
	runtime = await TedixEmDashRuntime.create({
		config: {
			database: {
				entrypoint: `tenant-mcp-writes-${runtimeCount}`,
				config: { url },
				type: "sqlite",
			},
		},
		plugins: [],
		createDialect: () => createDialect({ url }),
		createStorage: null,
		sandboxEnabled: false,
		sandboxedPluginEntries: [],
		createSandboxRunner: null,
	});
});

afterEach(async () => {
	await runtime.stopCron();
	await runtime.db.destroy();
	if (testDir) await rm(testDir, { recursive: true, force: true });
	testDir = undefined;
});

function proxyContext(
	serviceApiKey: string,
	fetch: (request: Request) => Promise<Response>,
): CmsProxyContext {
	return {
		orgSlug: "acme",
		forwardedAuth: undefined,
		serviceApiKey,
		internalAuthToken: undefined,
		environment: "production",
		cmsDispatch: { fetch } as unknown as Fetcher,
	};
}

async function recordToolCall(request: Request, toolCalls: string[]) {
	const body = (await request.clone().json()) as {
		method?: string;
		params?: { name?: string };
	};
	if (body.method === "tools/call") toolCalls.push(body.params!.name!);
}

/**
 * A Site Builder context whose CMS dispatch serves the tenant MCP endpoint
 * from the released Emdash route, and records (without serving) any REST
 * request so a test can prove which transport a call took.
 */
function tenantContext(
	options: { role?: number; tokenScopes?: string[] } = {},
) {
	const toolCalls: string[] = [];
	const restRequests: string[] = [];
	const invalidatedTags: string[][] = [];
	const urlPatternInvalidations: number[] = [];
	// The request-scoped handlers object the Emdash middleware builds from the
	// runtime (astro/middleware.ts): runtime methods plus the URL-pattern cache
	// invalidator that schema mutations call.
	const handlers = new Proxy(runtime, {
		get(target, prop) {
			if (prop === "invalidateUrlPatternCache") {
				return () => urlPatternInvalidations.push(Date.now());
			}
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const ctx = proxyContext("ec_pat_secret", async (request) => {
		const url = new URL(request.url);
		if (url.pathname !== "/_emdash/api/mcp") {
			restRequests.push(`${request.method} ${url.pathname}`);
			return Response.json(
				{ success: false, error: { code: "TEST", message: "REST hit" } },
				{ status: 418 },
			);
		}
		if (request.method !== "POST") {
			return mcpGet({} as Parameters<typeof mcpGet>[0]);
		}
		await recordToolCall(request, toolCalls);
		return mcpPost({
			request,
			locals: {
				emdash: handlers,
				user: { id: "service", role: options.role ?? ROLE_ADMIN },
				tokenScopes: options.tokenScopes,
			},
			cache: {
				enabled: true,
				invalidate: async ({ tags }: { tags: string[] }) => {
					invalidatedTags.push(tags);
				},
			},
		} as unknown as Parameters<typeof mcpPost>[0]);
	});
	return {
		ctx,
		toolCalls,
		restRequests,
		invalidatedTags,
		urlPatternInvalidations,
	};
}

function payload(result: ToolResult): Record<string, any> {
	expect(result.isError, result.content[0]?.text).toBeUndefined();
	const parsed = JSON.parse(result.content[0]?.text ?? "{}");
	expect(parsed.success).toBe(true);
	return parsed.data;
}

async function createDraft(title: string): Promise<string> {
	const created = await runtime.handleContentCreate("pages", {
		data: { title },
	});
	if (!created.success) throw new Error(created.error.message);
	return created.data.item.id as string;
}

async function lockByAnotherEditor(id: string) {
	await runtime.db
		.insertInto("users")
		.values({ id: "editor", email: "editor@example.com", role: 40 })
		.execute();
	const lock = await handleEntryLockAcquire(runtime.db, "pages", id, "editor");
	expect(lock.success).toBe(true);
}

function expectRefused(result: ToolResult, code: string | RegExp) {
	expect(result.isError).toBe(true);
	if (typeof code === "string") expect(result.content[0]?.text).toContain(code);
	else expect(result.content[0]?.text).toMatch(code);
}

describe("Site Builder content and schema writes over the released Emdash MCP route", () => {
	it("updates and publishes natively under a current _rev and rejects a stale one", async () => {
		const id = await createDraft("Draft");
		const { ctx, toolCalls, restRequests, invalidatedTags } = tenantContext();
		const page = { collection: "pages", id };

		const staleRev = payload(await callCmsRest(ctx, "content_get", page))
			._rev as string;

		const updated = payload(
			await callCmsRest(ctx, "content_update", {
				...page,
				data: { title: "Edited" },
				_rev: staleRev,
			}),
		);
		expect(updated.item.data.title).toBe("Edited");
		expect(typeof updated._rev).toBe("string");
		expect(updated._rev).not.toBe(staleRev);

		expectRefused(
			await callCmsRest(ctx, "content_update", {
				...page,
				data: { title: "Lost update" },
				_rev: staleRev,
			}),
			"CONFLICT",
		);
		expectRefused(
			await callCmsRest(ctx, "content_publish", { ...page, _rev: staleRev }),
			"CONFLICT",
		);

		const published = payload(
			await callCmsRest(ctx, "content_publish", {
				...page,
				_rev: updated._rev,
			}),
		);
		expect(published.item.status).toBe("published");

		const live = await runtime.handleContentGet("pages", id);
		if (!live.success) throw new Error(live.error.message);
		expect(live.data.item.data.title).toBe("Edited");
		expect(live.data.item.status).toBe("published");

		// Every call rode tools/call exactly once, never the REST API, and the
		// successful writes invalidated the entry's route-cache tags.
		expect(toolCalls).toEqual([
			"content_get",
			"content_update",
			"content_update",
			"content_publish",
			"content_publish",
		]);
		expect(restRequests).toEqual([]);
		expect(invalidatedTags).toContainEqual(["pages", id]);
	});

	it.each(["content_unpublish", "content_schedule", "content_discard_draft"])(
		"guards %s with the current native revision",
		async (tool) => {
			const id = await createDraft("Draft");
			const { ctx, toolCalls, restRequests } = tenantContext();
			const page = { collection: "pages", id };
			const read = payload(await callCmsRest(ctx, "content_get", page));
			const updated = payload(
				await callCmsRest(ctx, "content_update", {
					...page,
					data: { title: "Edited" },
					_rev: read._rev,
				}),
			);
			const args =
				tool === "content_schedule"
					? { ...page, scheduledAt: "2099-01-01T00:00:00Z" }
					: page;
			const stale = await callCmsRest(ctx, tool, { ...args, _rev: read._rev });
			expect(stale.isError).toBe(true);
			expect(stale._meta?.code).toBe("CONFLICT");
			payload(await callCmsRest(ctx, tool, { ...args, _rev: updated._rev }));
			expect(toolCalls.slice(-2)).toEqual([tool, tool]);
			expect(restRequests).toEqual([]);
		},
	);

	it("trashes, restores, duplicates, unschedules and permanently deletes natively", async () => {
		const id = await createDraft("Original");
		const { ctx, toolCalls, restRequests, invalidatedTags } = tenantContext();
		const page = { collection: "pages", id };

		const copy = payload(await callCmsRest(ctx, "content_duplicate", page));
		expect(copy.item.id).not.toBe(id);
		expect(copy.item.status).toBe("draft");

		const scheduledAt = new Date(Date.now() + 86_400_000).toISOString();
		const scheduled = await runtime.handleContentSchedule(
			"pages",
			id,
			scheduledAt,
		);
		if (!scheduled.success) throw new Error(scheduled.error.message);
		const unscheduled = payload(
			await callCmsRest(ctx, "content_unschedule", page),
		);
		expect(unscheduled.item.scheduledAt ?? null).toBeNull();

		payload(await callCmsRest(ctx, "content_delete", page));
		const trashed = payload(
			await callCmsRest(ctx, "content_list_trashed", { collection: "pages" }),
		);
		expect(trashed.items.map((item: { id: string }) => item.id)).toEqual([id]);

		payload(await callCmsRest(ctx, "content_restore", page));
		expect((await runtime.handleContentGet("pages", id)).success).toBe(true);

		payload(await callCmsRest(ctx, "content_delete", page));
		payload(await callCmsRest(ctx, "content_permanent_delete", page));
		expect(
			(await runtime.handleContentGetIncludingTrashed("pages", id)).success,
		).toBe(false);

		expect(toolCalls).toEqual([
			"content_duplicate",
			"content_unschedule",
			"content_delete",
			"content_list_trashed",
			"content_restore",
			"content_delete",
			"content_permanent_delete",
		]);
		expect(restRequests).toEqual([]);
		expect(invalidatedTags).toContainEqual(["pages", id]);
	});

	it("refuses a native write while another editor holds the entry lock", async () => {
		const id = await createDraft("Locked");
		await lockByAnotherEditor(id);
		const { ctx } = tenantContext();
		const page = { collection: "pages", id };

		expectRefused(
			await callCmsRest(ctx, "content_delete", page),
			"ENTRY_LOCKED",
		);
		expect((await runtime.handleContentGet("pages", id)).success).toBe(true);

		const override = { ...page, overrideLock: true };
		payload(await callCmsRest(ctx, "content_delete", override));
		expect((await runtime.handleContentGet("pages", id)).success).toBe(false);
	});

	it("restores through native lock policy only with explicit override and retains permissions", async () => {
		const id = await createDraft("Original");
		const { ctx } = tenantContext();
		const page = { collection: "pages", id };
		const { _rev } = payload(await callCmsRest(ctx, "content_get", page));
		const data = { title: "Revision" };
		payload(await callCmsRest(ctx, "content_update", { ...page, _rev, data }));
		const revisionId = payload(await callCmsRest(ctx, "revision_list", page))
			.items[0].id;
		await lockByAnotherEditor(id);
		for (const overrideLock of [undefined, false]) {
			const args = { revisionId, overrideLock };
			expectRefused(
				await callCmsRest(ctx, "revision_restore", args),
				"ENTRY_LOCKED",
			);
		}
		for (const options of [
			{ role: ROLE_SUBSCRIBER },
			{ tokenScopes: ["content:read"] },
		]) {
			expectRefused(
				await callCmsRest(tenantContext(options).ctx, "revision_restore", {
					revisionId,
					overrideLock: true,
				}),
				/INSUFFICIENT_(PERMISSIONS|SCOPE)/,
			);
		}
		const restored = payload(
			await callCmsRest(ctx, "revision_restore", {
				revisionId,
				overrideLock: true,
			}),
		);
		expect(restored.item.data.title).toBe("Revision");
		expect(restored.item.status).toBe("draft");
	});

	it("never widens access: a subscriber or read-scoped token cannot use the native writes", async () => {
		const id = await createDraft("Unpublished draft");
		const subscriber = tenantContext({ role: ROLE_SUBSCRIBER });

		const page = { collection: "pages", id };
		const duplicate = await callCmsRest(
			subscriber.ctx,
			"content_duplicate",
			page,
		);
		expectRefused(duplicate, "INSUFFICIENT_PERMISSIONS");
		expect(duplicate.content[0]?.text).not.toContain("Unpublished draft");

		const readOnly = tenantContext({ tokenScopes: ["content:read"] });
		expectRefused(
			await callCmsRest(readOnly.ctx, "content_delete", page),
			"INSUFFICIENT_SCOPE",
		);
		expectRefused(
			await callCmsRest(readOnly.ctx, "schema_update_collection", {
				slug: "pages",
				label: "Hijacked",
			}),
			"INSUFFICIENT_SCOPE",
		);

		const current = await runtime.handleContentGet("pages", id);
		if (!current.success) throw new Error(current.error.message);
		expect(current.data.item.status).toBe("draft");
	});

	it("updates collection settings and block types natively with fingerprint conflicts", async () => {
		const { ctx, toolCalls, restRequests, urlPatternInvalidations } =
			tenantContext();

		const collection = payload(
			await callCmsRest(ctx, "schema_update_collection", {
				slug: "pages",
				label: "Seiten",
				urlPattern: "/seiten/{slug}",
				hasSeo: true,
			}),
		);
		expect(collection.item ?? collection).toMatchObject({
			slug: "pages",
			label: "Seiten",
			urlPattern: "/seiten/{slug}",
			hasSeo: true,
		});
		expect(urlPatternInvalidations).toHaveLength(1);

		const created = payload(
			await callCmsRest(ctx, "schema_create_block_type", {
				slug: "hero",
				label: "Hero",
				fields: [{ slug: "headline", label: "Headline", type: "string" }],
			}),
		);
		const fingerprint = created.item.versions.find(
			(version: { version: number }) =>
				version.version === created.item.currentVersion,
		).fingerprint as string;

		const listed = payload(
			await callCmsRest(ctx, "schema_list_block_types", {}),
		);
		expect(listed.items.map((item: { slug: string }) => item.slug)).toContain(
			"hero",
		);
		payload(await callCmsRest(ctx, "schema_get_block_type", { slug: "hero" }));

		expectRefused(
			await callCmsRest(ctx, "schema_update_block_type", {
				slug: "hero",
				expectedFingerprint: "stale",
				label: "Stale",
			}),
			"CONFLICT",
		);
		const updated = payload(
			await callCmsRest(ctx, "schema_update_block_type", {
				slug: "hero",
				expectedFingerprint: fingerprint,
				label: "Hero banner",
			}),
		);
		expect(updated.item.label).toBe("Hero banner");

		expectRefused(
			await callCmsRest(ctx, "schema_activate_block_type_version", {
				slug: "hero",
				version: 1,
				expectedFingerprint: "stale",
			}),
			"CONFLICT",
		);

		expect(toolCalls).toEqual([
			"schema_update_collection",
			"schema_create_block_type",
			"schema_list_block_types",
			"schema_get_block_type",
			"schema_update_block_type",
			"schema_update_block_type",
			"schema_activate_block_type_version",
		]);
		expect(restRequests).toEqual([]);
	});
});

/**
 * A Site Builder context whose CMS dispatch runs every request through the
 * released Emdash auth middleware with a real PAT stored in the site database:
 * the middleware resolves the token, enforces its REST scope rules, and hands
 * off to the released byline REST routes or the MCP route.
 */
function authenticatedTenant(token: string) {
	const toolCalls: string[] = [];
	const restRequests: string[] = [];
	const handlers = new Proxy(runtime, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const routeFor = (
		pathname: string,
	): { module: RouteModule; params: Record<string, string> } | null => {
		if (pathname === "/_emdash/api/mcp") {
			return { module: { GET: mcpGet, POST: mcpPost }, params: {} };
		}
		const match =
			/^\/_emdash\/api\/admin\/bylines(?:\/([^/]+)(\/translations)?)?$/.exec(
				pathname,
			);
		if (!match) return null;
		if (!match[1]) return { module: bylinesRoute, params: {} };
		return {
			module: match[2] ? bylineTranslationsRoute : bylineRoute,
			params: { id: decodeURIComponent(match[1]) },
		};
	};
	const ctx = proxyContext(token, async (request) => {
		const url = new URL(request.url);
		const route = routeFor(url.pathname);
		if (!route) return new Response(null, { status: 404 });
		if (url.pathname !== "/_emdash/api/mcp") {
			restRequests.push(`${request.method} ${url.pathname}`);
		} else if (request.method === "POST") {
			await recordToolCall(request, toolCalls);
		}
		const context = {
			request,
			url,
			params: route.params,
			locals: { emdash: handlers },
			cache: { enabled: false },
			session: undefined,
		};
		const handler = route.module[request.method] as
			| ((routeContext: typeof context) => Promise<Response>)
			| undefined;
		const middleware = authMiddleware as unknown as (
			routeContext: typeof context,
			next: () => Promise<Response>,
		) => Promise<Response>;
		return middleware(context, async () =>
			handler ? handler(context) : new Response(null, { status: 405 }),
		);
	});
	return { ctx, toolCalls, restRequests };
}

describe("byline tools keep the REST admin-scope requirement", () => {
	beforeEach(async () => {
		await runtime.db
			.insertInto("users")
			.values({ id: "owner", email: "owner@example.com", role: ROLE_ADMIN })
			.execute();
	});

	async function issueToken(scopes: string[]): Promise<string> {
		const created = await handleApiTokenCreate(runtime.db, "owner", {
			name: `test ${scopes.join(" ")}`,
			scopes,
		});
		if (!created.success) throw new Error(created.error.message);
		return created.data.token as string;
	}

	it("refuses a content-scoped service key on every byline tool and serves an admin key", async () => {
		const admin = authenticatedTenant(await issueToken(["admin"]));
		const content = authenticatedTenant(
			await issueToken(["content:read", "content:write"]),
		);

		// The widening this guards against: the native byline tool accepts the
		// content-scoped key outright.
		const nativeList = await callTenantMcpTool(content.ctx, "byline_list", {});
		expect(nativeList.isError).toBeUndefined();

		const created = payload(
			await callCmsRest(admin.ctx, "byline_create", {
				slug: "jordan",
				displayName: "Jordan",
				isGuest: true,
			}),
		);
		const id = (created.item ?? created).id as string;
		expect(typeof id).toBe("string");

		const calls: Array<[string, Record<string, unknown>]> = [
			["byline_list", { limit: 5 }],
			["byline_get", { id }],
			["byline_translations", { id }],
			["byline_create", { slug: "sam", displayName: "Sam", isGuest: true }],
		];
		for (const [tool, args] of calls) {
			const refused = await callCmsRest(content.ctx, tool, args);
			expect(refused.isError, tool).toBe(true);
			expect(refused.content[0]?.text, tool).toContain("403");
			expect(refused.content[0]?.text, tool).toContain("INSUFFICIENT_SCOPE");

			const served = await callCmsRest(admin.ctx, tool, args);
			expect(served.isError, served.content[0]?.text).toBeUndefined();
		}

		const listed = payload(
			await callCmsRest(admin.ctx, "byline_list", { limit: 5 }),
		);
		expect(
			listed.items.map((byline: { slug: string }) => byline.slug).sort(),
		).toEqual(["jordan", "sam"]);

		// Only the deliberate native probe above rode tools/call; every byline
		// tool went through the scope-enforcing REST middleware.
		expect(content.toolCalls).toEqual(["byline_list"]);
		expect(admin.toolCalls).toEqual([]);
		expect(content.restRequests).toEqual([
			"GET /_emdash/api/admin/bylines",
			`GET /_emdash/api/admin/bylines/${id}`,
			`GET /_emdash/api/admin/bylines/${id}/translations`,
			"POST /_emdash/api/admin/bylines",
		]);
	});
});
