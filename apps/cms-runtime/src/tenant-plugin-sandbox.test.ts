import { env, exports as workerExports } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import { closeCmsRestoreFence } from "@tedix/db/queries/cms-restore-fences/fences";
import {
	HookPipeline,
	type PluginManifest,
	type ResolvedPlugin,
	type SandboxedPluginInstance,
	type SerializedRequest,
} from "emdash";
import type { EmDashDBStub } from "./emdash-db";
import { tenantPluginCanaryEnabled } from "./tenant-entrypoint";
import {
	type PluginHostResult,
	TenantPluginHost,
	type TenantPluginHostScope,
} from "./tenant-plugin-executor";

const {
	LOADER: loader,
	DB_DO: namespace,
	PLATFORM_DB: platformD1,
} = env as unknown as {
	LOADER: WorkerLoader;
	DB_DO: DurableObjectNamespace;
	PLATFORM_DB: D1Database;
};
const platformDb = createDbQueryClient(platformD1);

beforeAll(async () => {
	await platformD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_sites (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, status TEXT NOT NULL, restore_epoch INTEGER NOT NULL DEFAULT 0, config TEXT)",
		)
		.run();
	await platformD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_restore_fences (site_id TEXT PRIMARY KEY, slug TEXT NOT NULL, generation TEXT NOT NULL, capture_id TEXT NOT NULL, restore_epoch INTEGER, closed_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))",
		)
		.run();
	await platformD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_deprovision_operations (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'queued')",
		)
		.run();
	await platformD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_restore_permits (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, slug TEXT NOT NULL, restore_epoch INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, entered_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))",
		)
		.run();
	await platformD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_capture_cron_pauses (site_id TEXT PRIMARY KEY, slug TEXT NOT NULL, capture_id TEXT NOT NULL, expires_at_unix INTEGER NOT NULL, drained_at_unix INTEGER)",
		)
		.run();
});

async function registerSite(slug: string, siteId: string): Promise<void> {
	await platformD1
		.prepare("INSERT INTO cms_sites (id, slug, status) VALUES (?, ?, 'active')")
		.bind(siteId, slug)
		.run();
}

function tenantDb(slug: string): EmDashDBStub {
	return namespace.get(namespace.idFromName(slug)) as unknown as EmDashDBStub;
}

async function seedRegistryPlugin(
	slug: string,
	manifest = SANDBOX_MANIFEST,
	{
		status = "active",
		code = SANDBOX_CODE,
	}: { status?: string; code?: string | null } = {},
): Promise<void> {
	const db = tenantDb(slug);
	await db.query(
		"CREATE TABLE IF NOT EXISTS _plugin_storage (plugin_id TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, revision TEXT NOT NULL, updated_at TEXT, PRIMARY KEY (plugin_id, collection, id))",
	);
	await db.query(
		"CREATE TABLE IF NOT EXISTS _plugin_state (plugin_id TEXT PRIMARY KEY, version TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL)",
	);
	await db.query(
		"INSERT INTO _plugin_state (plugin_id, version, status, source) VALUES (?, ?, ?, 'registry')",
		[manifest.id, manifest.version, status],
	);
	if (code !== null) mockCanonicalBundle(slug, manifest, code);
}

const SANDBOX_MANIFEST: PluginManifest = {
	id: "private-canary",
	version: "1.0.0",
	capabilities: [],
	allowedHosts: [],
	storage: {},
	hooks: ["plugin:install"],
	routes: [
		{ name: "read", public: false, permission: "plugins:manage" },
		{ name: "network", public: false, permission: "plugins:manage" },
	],
	admin: {},
};

const SANDBOX_CODE = `export default {
  hooks: {
    "plugin:install": async () => "installed"
  },
  routes: {
    read: async () => ({ value: "private route" }),
    network: async () => {
      try { await fetch("https://example.com/"); return "allowed"; }
      catch { return "blocked"; }
    }
  }
}`;

const NATIVE_KV_CODE = `let reads = 0;
export default {
  hooks: {
    "plugin:install": async (event, ctx) => {
      await ctx.kv.set("installed", event.value);
      const versioned = await ctx.kv.getVersioned("installed");
      const changed = await ctx.kv.compareAndSet("installed", versioned.revision, event.value + " updated");
      const stale = await ctx.kv.compareAndSet("installed", versioned.revision, "stale");
      return { changed: changed.applied, stale: stale.applied };
    }
  },
  routes: {
    read: async (_route, ctx) => ({ value: await ctx.kv.get("installed"), reads: ++reads }),
    network: async (_route, ctx) => {
      try { await ctx.kv.set("settings:secret", "forbidden"); return "unexpected settings"; }
      catch (error) { return error.message; }
    }
  }
}`;

const ROUTE_REQUEST: SerializedRequest = {
	url: "https://site.test/_emdash/api/plugins/private-canary/read",
	method: "POST",
	headers: {},
	meta: { ip: null, userAgent: null, referer: null, geo: null },
};

const canonicalBundleObjects = new Map<string, string>();

beforeEach(() => {
	vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
		const url = typeof input === "string" ? input : input.toString();
		const body = canonicalBundleObjects.get(url);
		return body === undefined
			? new Response("Not Found", { status: 404 })
			: new Response(body, {
					headers: {
						"content-length": String(new TextEncoder().encode(body).byteLength),
					},
				});
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	canonicalBundleObjects.clear();
});

function mockCanonicalBundle(
	slug: string,
	manifest: PluginManifest = SANDBOX_MANIFEST,
	code = SANDBOX_CODE,
): void {
	for (const [name, body] of [
		["manifest.json", JSON.stringify(manifest)],
		["backend.js", code],
	] as const) {
		canonicalBundleObjects.set(
			`https://api.cloudflare.com/client/v4/accounts/test-account/r2/buckets/test-bucket-${slug}/objects/${encodeURIComponent(`registry/${manifest.id}/${manifest.version}/${name}`)}`,
			body,
		);
	}
}

function pluginHost(slug: string, siteId = crypto.randomUUID()) {
	const factories = workerExports as unknown as {
		TenantPluginHost(options: { props: TenantPluginHostScope }): Pick<
			TenantPluginHost,
			"invokeHook" | "invokeRoute"
		> & {
			validateBundle(
				manifest: unknown,
				code: string,
			): Promise<PluginHostResult>;
		};
	};
	return factories.TenantPluginHost({
		props: {
			tenantSlug: slug,
			siteId,
			restoreEpoch: 0,
			bucketName: `test-bucket-${slug}`,
			accountId: "test-account",
			r2Token: "test-token",
		},
	});
}

/**
 * Emdash's CloudflareSandboxRunner reads LOADER from cloudflare:workers inside
 * the CMS tenant isolate. Keep this platform probe on the real Workers test
 * pool: a mock WorkerLoader can accidentally make nested loading look viable.
 */
describe("tenant plugin Worker Loader transport", () => {
	test("rejects forwarding WorkerLoader into a tenant isolate", async () => {
		const worker = loader.get(
			`nested-loader-probe:${crypto.randomUUID()}`,
			() => ({
				compatibilityDate: "2026-05-14",
				mainModule: "tenant.mjs",
				modules: {
					"tenant.mjs": {
						js: `export default { fetch() { return new Response("nested Loader available"); } };`,
					},
				},
				env: { LOADER: loader },
			}),
		);

		await expect(
			worker.getEntrypoint().fetch(new Request("https://probe.test/")),
		).rejects.toThrow(/WorkerLoader.*does not support serialization/);
	});

	test("rejects transferring a tenant entrypoint into a plugin worker", async () => {
		const runId = crypto.randomUUID();
		const tenant = loader.get(`tenant-bridge-probe:${runId}`, () => ({
			compatibilityDate: "2026-05-14",
			mainModule: "tenant.mjs",
			modules: {
				"tenant.mjs": {
					js: `import { WorkerEntrypoint } from "cloudflare:workers";
						export default class Tenant extends WorkerEntrypoint {
						  async read() { return "tenant"; }
						}`,
				},
			},
		}));
		const plugin = loader.get(`plugin-bridge-probe:${runId}`, () => ({
			compatibilityDate: "2026-05-14",
			mainModule: "plugin.mjs",
			modules: {
				"plugin.mjs": {
					js: `export default { fetch() { return new Response("bridge transferred"); } };`,
				},
			},
			env: { BRIDGE: tenant.getEntrypoint() },
		}));
		await expect(
			plugin.getEntrypoint().fetch(new Request("https://probe.test/")),
		).rejects.toThrow(
			/Entrypoints to dynamically-loaded workers cannot be transferred/,
		);
	});
});

describe("parent-hosted Emdash sandbox runner", () => {
	test("only the exact disposable site ID receives a plugin host", () => {
		const siteId = crypto.randomUUID();
		expect(tenantPluginCanaryEnabled(undefined, siteId)).toBe(false);
		expect(tenantPluginCanaryEnabled("*", siteId)).toBe(false);
		expect(tenantPluginCanaryEnabled(crypto.randomUUID(), siteId)).toBe(false);
		expect(tenantPluginCanaryEnabled(siteId, siteId)).toBe(true);
	});

	test("validates a private zero-capability bundle before any tenant state exists", async () => {
		const host = pluginHost("runner-preflight");
		const manifest = { ...SANDBOX_MANIFEST, admin: { pages: [], widgets: [] } };
		expect(await host.validateBundle(manifest, SANDBOX_CODE)).toEqual({
			ok: true,
			value: null,
		});
	}, 15_000);

	test("preflight rejects unsupported manifest declarations and empty bundles", () => {
		// The Workers pool exercises RPC above. Call the synchronous host method
		// directly for the policy matrix to avoid one RPC round trip per case.
		const host = new TenantPluginHost(createExecutionContext(), {
			LOADER: loader,
			DB_DO: namespace,
		});
		for (const changes of [
			{ capabilities: ["network:request"] },
			{ allowedHosts: ["example.com"] },
			{ storage: { records: {} } },
			{ admin: { pages: [{ id: "extension" }] } },
			{ admin: { widgets: [{ id: "extension" }] } },
			{ hooks: [] },
			{ routes: [{ name: "read", public: true }] },
			{ routes: [{ name: "read", response: "raw" }] },
		]) {
			expect(
				host.validateBundle({ ...SANDBOX_MANIFEST, ...changes }, SANDBOX_CODE),
				JSON.stringify(changes),
			).toMatchObject({
				ok: false,
				error: expect.stringMatching(
					/unsupported host access|Invalid sandbox plugin/,
				),
			});
		}
		expect(host.validateBundle(SANDBOX_MANIFEST, "")).toMatchObject({
			ok: false,
			error: expect.stringMatching(/Invalid sandbox plugin bundle/),
		});
	});

	test("keeps field widgets declarative at validation and revalidates the canonical bundle at execution", async () => {
		const slug = `widget-${crypto.randomUUID().slice(0, 12)}`;
		const host = pluginHost(slug);
		const element = {
			type: "text_input",
			action_id: "caption",
			label: "Caption",
		} as const;
		const widget = {
			name: "caption",
			label: "Caption details",
			fieldTypes: ["json"],
			elements: [element],
		} satisfies NonNullable<PluginManifest["admin"]["fieldWidgets"]>[number];
		const manifest = {
			...SANDBOX_MANIFEST,
			admin: { fieldWidgets: [widget] },
		};
		expect(await host.validateBundle(manifest, SANDBOX_CODE)).toEqual({
			ok: true,
			value: null,
		});
		for (const admin of [
			{ fieldWidgets: [widget, { ...widget, name: "second" }] },
			{ fieldWidgets: [{ ...widget, fieldTypes: ["text"] }] },
			{ fieldWidgets: [{ ...widget, elements: [element, element] }] },
			{ fieldWidgets: [{ ...widget, entry: "admin.js" }] },
			{
				fieldWidgets: [
					{ ...widget, elements: [{ ...element, type: "media_picker" }] },
				],
			},
			{
				fieldWidgets: [
					{ ...widget, elements: [{ ...element, action_id: "constructor" }] },
				],
			},
			{
				fieldWidgets: [
					{ ...widget, elements: [{ ...element, route: "read" }] },
				],
			},
		]) {
			expect(
				await host.validateBundle({ ...manifest, admin }, SANDBOX_CODE),
				JSON.stringify(admin),
			).toMatchObject({
				ok: false,
				error: expect.stringMatching(
					/unsupported host access|Invalid sandbox plugin/,
				),
			});
		}
		await seedRegistryPlugin(slug, manifest);
		const install = () =>
			host.invokeHook(manifest.id, manifest.version, "plugin:install", {});
		expect(await install()).toEqual({ ok: true, value: "installed" });
		mockCanonicalBundle(slug, {
			...manifest,
			admin: { ...manifest.admin, entry: "untrusted-admin.js" },
		});
		expect(await install()).toMatchObject({
			ok: false,
			error: expect.stringMatching(/unsupported host access/),
		});
	}, 15_000);

	test("tenant isolate runs canonical plugin code through its parent host with outbound fetch disabled", async () => {
		const slug = `runner-tenant-${crypto.randomUUID().slice(0, 12)}`;
		await seedRegistryPlugin(slug);
		const host = pluginHost(slug);
		const tenant = loader.get(`runner-tenant:${slug}`, () => ({
			compatibilityDate: "2026-05-14",
			mainModule: "tenant.mjs",
			modules: {
				"tenant.mjs": {
					js: `import { WorkerEntrypoint } from "cloudflare:workers";
export default class Tenant extends WorkerEntrypoint {
  async install(pluginId, version, suppliedCode) {
    return this.env.PLUGIN_HOST.invokeHook(pluginId, version, "plugin:install", { suppliedCode });
  }
  async route(pluginId, version, name, request) {
    return this.env.PLUGIN_HOST.invokeRoute(pluginId, version, name, {}, request);
  }
}`,
				},
			},
			env: { PLUGIN_HOST: host },
		}));
		const entrypoint = tenant.getEntrypoint() as unknown as {
			install(
				pluginId: unknown,
				version: string,
				suppliedCode: string,
			): Promise<PluginHostResult>;
			route(
				pluginId: string,
				version: string,
				name: string,
				request: SerializedRequest,
			): Promise<PluginHostResult>;
		};
		const { id, version } = SANDBOX_MANIFEST;
		expect(
			await entrypoint.install(
				id,
				version,
				`export default {hooks:{"plugin:install":async () => "forged"}}`,
			),
		).toEqual({ ok: true, value: "installed" });
		expect(
			await entrypoint.install(SANDBOX_MANIFEST, version, SANDBOX_CODE),
		).toMatchObject({
			ok: false,
			error: expect.stringMatching(/Invalid plugin tenant scope/),
		});
		expect(await entrypoint.route(id, version, "read", ROUTE_REQUEST)).toEqual({
			ok: true,
			value: { value: "private route" },
		});
		expect(
			await entrypoint.route(id, version, "network", {
				...ROUTE_REQUEST,
				url: "https://site.test/_emdash/api/plugins/private-canary/network",
			}),
		).toEqual({ ok: true, value: "blocked" });
		expect(
			await host.invokeHook(id, version, "plugin:activate", {}),
		).toMatchObject({
			ok: false,
			error: expect.stringMatching(/not declared/),
		});
	}, 15_000);

	test("isolates native KV and Worker state by tenant and plugin", async () => {
		const slug = `runner-kv-${crypto.randomUUID().slice(0, 12)}`;
		const otherSlug = `runner-kv-other-${crypto.randomUUID().slice(0, 12)}`;
		const otherManifest = { ...SANDBOX_MANIFEST, id: "other-plugin" };
		for (const [tenant, manifest] of [
			[slug, SANDBOX_MANIFEST],
			[slug, otherManifest],
			[otherSlug, SANDBOX_MANIFEST],
		] as const) {
			await seedRegistryPlugin(tenant, manifest, { code: NATIVE_KV_CODE });
		}
		const siteId = crypto.randomUUID();
		const otherSiteId = crypto.randomUUID();
		await registerSite(slug, siteId);
		await registerSite(otherSlug, otherSiteId);
		const runner = pluginHost(slug, siteId);
		const otherRunner = pluginHost(otherSlug, otherSiteId);
		const { id, version } = SANDBOX_MANIFEST;
		const read = (target: typeof runner, pluginId = id) =>
			target.invokeRoute(pluginId, version, "read", {}, ROUTE_REQUEST);
		expect(await read(runner)).toEqual({
			ok: true,
			value: { value: null, reads: 1 },
		});
		expect(
			await runner.invokeHook(id, version, "plugin:install", {
				value: "native",
			}),
		).toEqual({ ok: true, value: { changed: true, stale: false } });
		expect(await read(runner)).toEqual({
			ok: true,
			value: { value: "native updated", reads: 2 },
		});
		expect(await read(runner, otherManifest.id)).toEqual({
			ok: true,
			value: { value: null, reads: 1 },
		});
		expect(await read(otherRunner)).toEqual({
			ok: true,
			value: { value: null, reads: 1 },
		});
		expect(
			await runner.invokeRoute(id, version, "network", {}, ROUTE_REQUEST),
		).toEqual({ ok: true, value: "Invalid plugin KV key" });
	}, 20_000);

	test.each<{
		name: string;
		version?: string;
		error?: RegExp;
		status?: string;
		code?: string | null;
	}>([
		{ name: "wrong version", version: "2.0.0", error: /not active/ },
		{ name: "inactive state", status: "inactive", error: /not active/ },
		{
			name: "active state without a canonical registry bundle",
			code: null,
			error: /Canonical plugin bundle is unavailable/,
		},
		{
			name: "malformed canonical code",
			code: "export default { hooks: { 'plugin:install': ( } }",
		},
	])(
		"denies $name before install can succeed",
		async ({ version = SANDBOX_MANIFEST.version, error, status, code }) => {
			const tenant = `runner-deny-${crypto.randomUUID().slice(0, 12)}`;
			await seedRegistryPlugin(tenant, SANDBOX_MANIFEST, { status, code });
			expect(
				await pluginHost(tenant).invokeHook(
					SANDBOX_MANIFEST.id,
					version,
					"plugin:install",
					{},
				),
			).toMatchObject({
				ok: false,
				...(error && { error: expect.stringMatching(error) }),
			});
		},
		15_000,
	);
});

describe("capability-gated content notifications", () => {
	const manifest: PluginManifest = {
		...SANDBOX_MANIFEST,
		id: "content-notifier",
		capabilities: ["content:read"],
		hooks: [
			"plugin:install",
			{ name: "content:afterSave", errorPolicy: "continue" },
			{ name: "content:afterPublish", errorPolicy: "continue" },
		],
	};
	const code = `export default {
		hooks: {
			"plugin:install": async () => {},
			"content:afterSave": async (event, ctx) => {
				await ctx.kv.set("save", event);
				event.content.data.title = "plugin mutation";
				return { content: event.content, allowed: false };
			},
			"content:afterPublish": async (event, ctx) => {
				await ctx.kv.set("publish", event);
				if (event.content.data?.fail) throw new Error("notification failed");
			}
		}
	}`;

	test("requires explicit content disclosure and a nonblocking hook policy", async () => {
		const host = pluginHost("notification-policy");
		expect(await host.validateBundle(manifest, code)).toEqual({
			ok: true,
			value: null,
		});
		for (const hook of [
			"content:afterSave",
			{ name: "content:afterSave", errorPolicy: "abort" },
			{ name: "content:afterSave", errorPolicy: "continue", exclusive: true },
			{ name: "content:beforeSave", errorPolicy: "continue" },
		]) {
			expect(
				await host.validateBundle(
					{ ...manifest, hooks: ["plugin:install", hook] },
					code,
				),
				JSON.stringify(hook),
			).toMatchObject({
				ok: false,
			});
		}
	});

	test("native callback pipeline discloses bounded content without allowing a veto", async () => {
		// Runtime import keeps upstream source outside Tedix's type-check.
		const proxyModule = "../node_modules/emdash/src/plugins/sandbox/proxy";
		const { createSandboxedPluginProxy } = (await import(
			/* @vite-ignore */ proxyModule
		)) as {
			createSandboxedPluginProxy(
				manifest: PluginManifest,
				instance: SandboxedPluginInstance,
			): ResolvedPlugin;
		};
		const slug = `notification-${crypto.randomUUID().slice(0, 12)}`;
		const siteId = crypto.randomUUID();
		await seedRegistryPlugin(slug, manifest, { code });
		await registerSite(slug, siteId);
		const runner = pluginHost(slug, siteId);
		const invokeHook = async (name: string, event: unknown) => {
			const result = await runner.invokeHook(
				manifest.id,
				manifest.version,
				name,
				event,
			);
			if (!result.ok) throw new Error(result.error);
			return result.value;
		};
		const plugin = createSandboxedPluginProxy(manifest, {
			id: `${manifest.id}:${manifest.version}`,
			invokeHook,
			invokeRoute: async () => {
				throw new Error("No route in notification probe");
			},
			terminate: async () => {},
		});
		const pipeline = new HookPipeline([plugin], { db: {} as never });
		const content = { id: "entry", data: { title: "draft" } };
		expect(
			await pipeline.runContentAfterSave(content, "pages", true, {
				id: "private-actor",
				role: 50,
			}),
		).toMatchObject([{ success: true }]);
		expect(content.data.title).toBe("draft");
		expect(
			await pipeline.runContentAfterPublish(content, "pages"),
		).toMatchObject([{ success: true }]);
		const db = tenantDb(slug);
		expect(
			(
				await db.query(
					"SELECT id, data FROM _plugin_storage WHERE plugin_id = ? ORDER BY id",
					[manifest.id],
				)
			).rows,
		).toEqual([
			{ id: "publish", data: JSON.stringify({ content, collection: "pages" }) },
			{
				id: "save",
				data: JSON.stringify({ content, collection: "pages", isNew: true }),
			},
		]);
		// A failed notification reports the error without rolling back its KV write.
		expect(
			await pipeline.runContentAfterPublish({ data: { fail: true } }, "pages"),
		).toMatchObject([{ success: false }]);
		expect(
			(
				await db.query(
					"SELECT data FROM _plugin_storage WHERE plugin_id = ? AND id = 'publish'",
					[manifest.id],
				)
			).rows,
		).toEqual([
			{
				data: JSON.stringify({
					content: { data: { fail: true } },
					collection: "pages",
				}),
			},
		]);
		expect(
			await pipeline.runContentAfterPublish(content, "pages"),
		).toMatchObject([{ success: true }]);
		for (const event of [
			{ collection: "pages", content, isNew: "yes" },
			{
				collection: "pages",
				content: { title: "x".repeat(65536) },
				isNew: true,
			},
		]) {
			await expect(invokeHook("content:afterSave", event)).rejects.toThrow(
				/Invalid/,
			);
		}
		// Cached tenant metadata cannot grant a capability missing from canonical R2.
		const event = { content, collection: "pages", isNew: false };
		mockCanonicalBundle(slug, { ...manifest, capabilities: [] }, code);
		await expect(invokeHook("content:afterSave", event)).rejects.toThrow(
			/unsupported host access/,
		);
		mockCanonicalBundle(
			slug,
			manifest,
			`export default {
			hooks: { "plugin:install": async () => {}, "content:afterSave": async () => {} }
		}`,
		);
		// A stale host cannot disclose an event, even if its callback never writes KV.
		expect(
			await closeCmsRestoreFence(platformDb, {
				siteId,
				slug,
				generation: "notification-close",
				captureId: "capture",
			}),
		).toBe(true);
		await expect(invokeHook("content:afterSave", event)).rejects.toThrow(
			/restore fence unavailable/,
		);
	}, 30_000);
});
