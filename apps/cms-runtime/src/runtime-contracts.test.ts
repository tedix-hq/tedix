vi.mock("@tedix/db/queries/site-routing", () => ({
	getSiteRoutingPolicy: vi.fn(async () => null),
}));
import { env as workerEnv } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import {
	closeCmsRestoreFence,
	getCmsRestoreFenceState,
	releaseCmsRestoreFence,
} from "@tedix/db/queries/cms-restore-fences/fences";

import cmsRuntime from "./index";
import { TenantEmDashDB } from "./tenant-storage";
import { TenantRuntimeFailureTail } from "./tenant-failure-tail";
import {
	lookupUniqueRecoveryBundle,
	detectBundleDatabaseAdapter,
} from "./tenant-bundles";
import {
	databaseRuntimeAdminResponse,
	type DatabaseRuntimeAdminDependencies,
} from "./database-runtime-admin";
import { databaseDeprovisionAdminResponse } from "./database-deprovision-admin";
import {
	databaseContentRowsAdminResponse,
	databaseSchemaDiagnosticResponse,
	databaseStorageAdminResponse,
} from "./database-inspection-admin";
import {
	databaseRecoverAdminResponse,
	databaseRecoveryBookmarkAdminResponse,
} from "./database-recovery-admin";
import { mediaBucketAdminResponse } from "./media-bucket-admin";
import { cmsRecoveryAdminResponse } from "./recovery-admin";

import {
	canonicalizeSitemapUrls,
	sitemapUsesTrailingSlash,
} from "./public-proxy-sitemap";
import { shouldRedirectCmsOriginRequest, isSoftNotFound } from "./public-proxy";
import { EmDashDB } from "./emdash-db";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const { PLATFORM_DB: mediaAdminD1, DB_DO: tenantDatabases } =
	workerEnv as unknown as {
		PLATFORM_DB: D1Database;
		DB_DO: DurableObjectNamespace<EmDashDB>;
	};
const mediaAdminDb = createDbQueryClient(mediaAdminD1);

async function seedTenantStorage(
	sql: string,
	slug: string = crypto.randomUUID(),
) {
	const stub = durableObjectStubByName(tenantDatabases, workerEnv, slug);
	await runInDurableObject(stub, (_instance, state) => {
		state.storage.sql.exec(sql);
	});
	return stub;
}

beforeAll(async () => {
	await mediaAdminD1.exec(
		`
CREATE TABLE IF NOT EXISTS cms_sites (id TEXT PRIMARY KEY, organization_id TEXT, slug TEXT NOT NULL UNIQUE, name TEXT, description TEXT, status TEXT NOT NULL, restore_epoch INTEGER NOT NULL DEFAULT 0, canonical_url TEXT, custom_domain TEXT, public_path_prefix TEXT, template_slug TEXT, config TEXT, mcp_app_id TEXT, authoring_app_id TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS cms_restore_fences (site_id TEXT PRIMARY KEY, slug TEXT NOT NULL, generation TEXT NOT NULL, capture_id TEXT NOT NULL, restore_epoch INTEGER, closed_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP));
CREATE TABLE IF NOT EXISTS cms_deprovision_operations (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, slug TEXT NOT NULL, authoring_app_id TEXT, status TEXT NOT NULL DEFAULT 'queued', stage TEXT NOT NULL DEFAULT 'queued', deleted TEXT NOT NULL DEFAULT '[]', errors TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP), updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP));
CREATE TABLE IF NOT EXISTS cms_restore_permits (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, slug TEXT NOT NULL, restore_epoch INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, entered_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP));
CREATE TABLE IF NOT EXISTS cms_capture_cron_pauses (site_id TEXT PRIMARY KEY, slug TEXT NOT NULL, capture_id TEXT NOT NULL, expires_at_unix INTEGER NOT NULL, drained_at_unix INTEGER);
	`.trim(),
	);
});

async function mediaAdminSite(
	status: "active" | "paused" | "provisioning" = "active",
) {
	const siteId = crypto.randomUUID();
	const slug = `media-${siteId}`;
	await mediaAdminD1
		.prepare(
			"INSERT INTO cms_sites (id, organization_id, slug, status) VALUES (?, ?, ?, ?)",
		)
		.bind(siteId, "test-org", slug, status)
		.run();
	return { siteId, slug };
}

async function mediaAdminDeprovisionReceipt(siteId: string, slug: string) {
	await mediaAdminD1
		.prepare(
			"INSERT INTO cms_deprovision_operations (id, organization_id, slug, status) VALUES (?, ?, ?, 'running')",
		)
		.bind(siteId, "test-org", slug)
		.run();
}

const brokenD1 = {
	prepare: () => {
		throw new Error("D1 unavailable");
	},
} as unknown as D1Database;

function adminArgs(
	path: string,
	{
		slug = "tenant",
		method = "GET",
		token = "internal-secret",
		siteId,
		intent,
		platformDb = mediaAdminD1,
		stub,
	}: {
		slug?: string;
		method?: string;
		token?: string;
		siteId?: string;
		intent?: string;
		platformDb?: D1Database;
		stub?: object;
	} = {},
) {
	const url = new URL(`https://${slug}.cms.tedix.dev/_tedix/internal/${path}`);
	const headers = new Headers();
	if (token) headers.set("X-Tedix-CMS-Internal-Auth", token);
	if (intent) headers.set("X-Tedix-CMS-Media-Intent", intent);
	if (siteId) headers.set("X-Tedix-CMS-Site-Id", siteId);
	return {
		slug,
		url,
		request: new Request(url, { method, headers }),
		env: {
			CMS_INTERNAL_AUTH_TOKEN: "internal-secret",
			PLATFORM_DB: platformDb,
			DB_DO: { idFromName: (name: string) => name, get: () => stub },
		} as never,
	};
}

function mediaRequest(options: Parameters<typeof adminArgs>[1]) {
	return mediaBucketAdminResponse({
		accountId: "account",
		r2Token: "r2-token",
		...adminArgs("media-bucket", options),
	});
}

function provision(
	site: { slug: string; siteId?: string },
	intent?: string,
	platformDb = mediaAdminD1,
) {
	return mediaRequest({ ...site, method: "POST", intent, platformDb });
}

function missingBucket() {
	return Response.json(
		{ success: false, result: null, errors: [{ message: "not found" }] },
		{ status: 404 },
	);
}

function recoveryPurgeArgs(
	identity: { siteId: string; slug: string },
	options: {
		platformDb?: D1Database;
		onMediaDelete?: () => Promise<void>;
	} = {},
) {
	const captureId = crypto.randomUUID();
	const prefix = `recovery/${identity.siteId}/${captureId}/`;
	const objects = new Map<string, string>([
		[
			`${prefix}control.json`,
			JSON.stringify({
				version: 1,
				...identity,
				captureId,
				createdAt: new Date().toISOString(),
				state: "verified",
			}),
		],
		[`${prefix}manifest.json`, "private manifest"],
		[`${prefix}media/photo.png`, "private media"],
	]);
	const storage = {
		get: vi.fn(async (key: string) => {
			const value = objects.get(key);
			return value === undefined
				? null
				: { json: async () => JSON.parse(value) };
		}),
		put: vi.fn(async (key: string, value: string) => {
			objects.set(key, value);
			return {};
		}),
		delete: vi.fn(async (keys: string | string[]) => {
			for (const key of Array.isArray(keys) ? keys : [keys]) {
				if (key.endsWith("/media/photo.png")) await options.onMediaDelete?.();
				objects.delete(key);
			}
		}),
		list: vi.fn(async () => ({
			objects: [...objects.keys()]
				.filter((key) => key.startsWith(prefix))
				.map((key) => ({ key })),
		})),
	};
	const args = adminArgs(
		`database-runtime/recovery-captures?siteId=${identity.siteId}&captureId=${captureId}`,
		{ slug: identity.slug, method: "DELETE", platformDb: options.platformDb },
	);
	return {
		prefix,
		storage,
		objects,
		args: {
			...args,
			env: {
				CMS_INTERNAL_AUTH_TOKEN: "internal-secret",
				PLATFORM_DB: options.platformDb ?? mediaAdminD1,
				RECOVERY_STORAGE: storage,
				CMS_RECOVERY_WORKFLOW: {
					get: async () => {
						throw new Error("expired Workflow history");
					},
				},
			} as never,
		},
	};
}

describe("CMS recovery capture purge admission", () => {
	test("a current archived site retains purge access", async () => {
		const identity = await mediaAdminSite("paused");
		const harness = recoveryPurgeArgs(identity);
		expect((await cmsRecoveryAdminResponse(harness.args))?.status).toBe(200);
		expect(
			(await getCmsRestoreFenceState(mediaAdminDb, identity)).inFlight,
		).toBe(0);
	});

	test("an admitted purge drains before an exact-site restore fence releases", async () => {
		const identity = await mediaAdminSite();
		let finish!: () => void;
		const reachedMedia = Promise.withResolvers<void>();
		const harness = recoveryPurgeArgs(identity, {
			onMediaDelete: async () => {
				reachedMedia.resolve();
				await new Promise<void>((resolve) => (finish = resolve));
			},
		});
		const pending = cmsRecoveryAdminResponse(harness.args);
		await reachedMedia.promise;
		expect(
			(await getCmsRestoreFenceState(mediaAdminDb, identity)).inFlight,
		).toBe(1);
		const fence = {
			...identity,
			generation: crypto.randomUUID(),
			captureId: crypto.randomUUID(),
		};
		expect(await closeCmsRestoreFence(mediaAdminDb, fence)).toBe(true);
		expect(await releaseCmsRestoreFence(mediaAdminDb, fence)).toBe(false);
		finish();
		expect((await pending)?.status).toBe(200);
		expect(
			(await getCmsRestoreFenceState(mediaAdminDb, identity)).inFlight,
		).toBe(0);
		expect(await releaseCmsRestoreFence(mediaAdminDb, fence)).toBe(true);
	});

	test.each([
		["closed restore fence", mediaAdminD1, 409],
		["unavailable D1", brokenD1, 503],
	] as const)(
		"%s denies purge before accessing recovery storage",
		async (_reason, platformDb, status) => {
			const identity = await mediaAdminSite();
			if (platformDb === mediaAdminD1) {
				expect(
					await closeCmsRestoreFence(mediaAdminDb, {
						...identity,
						generation: crypto.randomUUID(),
						captureId: crypto.randomUUID(),
					}),
				).toBe(true);
				// A real close requires an active site; archive it only after close.
				await mediaAdminD1
					.prepare("UPDATE cms_sites SET status = 'paused' WHERE id = ?")
					.bind(identity.siteId)
					.run();
			}
			const { args, storage } = recoveryPurgeArgs(identity, { platformDb });
			expect((await cmsRecoveryAdminResponse(args))?.status).toBe(status);
			expect(storage.get).not.toHaveBeenCalled();
			expect(storage.delete).not.toHaveBeenCalled();
		},
	);

	test("a removed site purges only with its succeeded deprovision receipt", async () => {
		const identity = {
			siteId: crypto.randomUUID(),
			slug: `old-${crypto.randomUUID()}`,
		};
		const missingReceipt = recoveryPurgeArgs(identity);
		expect((await cmsRecoveryAdminResponse(missingReceipt.args))?.status).toBe(
			409,
		);
		expect(missingReceipt.storage.get).not.toHaveBeenCalled();
		await mediaAdminD1
			.prepare(
				"INSERT INTO cms_deprovision_operations (id, organization_id, slug, status) VALUES (?, 'test-org', ?, 'succeeded')",
			)
			.bind(identity.siteId, identity.slug)
			.run();
		await mediaAdminD1
			.prepare(
				"INSERT INTO cms_sites (id, organization_id, slug, status) VALUES (?, 'test-org', ?, 'active')",
			)
			.bind(crypto.randomUUID(), identity.slug)
			.run();
		const harness = recoveryPurgeArgs(identity);
		expect((await cmsRecoveryAdminResponse(harness.args))?.status).toBe(200);
		expect([...harness.objects.keys()]).toEqual([
			`${harness.prefix}control.json`,
		]);
	});
});

describe("dynamic tenant failure tail", () => {
	test("warns for auth rejections even with error logs and keeps failures at error level", async () => {
		const warnLog = vi
			.spyOn(console, "warn")
			.mockImplementation(() => undefined);
		const errorLog = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const tail = Object.assign(
			Object.create(TenantRuntimeFailureTail.prototype),
			{ ctx: { props: { slug: "tenant" } } },
		) as TenantRuntimeFailureTail;
		const rejection = {
			event: { response: { status: 401 } },
			exceptions: [],
			logs: [
				{
					level: "warn",
					message: JSON.stringify({
						event: "cms.descope_auth_rejected",
						code: "missing_session",
					}),
				},
			],
			outcome: "ok",
			wallTime: 123,
		};
		const errorEntry = { level: "error" };
		const rejectionWithErrorLog = {
			...rejection,
			logs: [...rejection.logs, errorEntry],
		};
		const failures = [
			{ ...rejection, event: { response: { status: 503 } } },
			{ ...rejection, exceptions: [{ name: "Error" }] },
			{ ...rejection, logs: [errorEntry] },
			{ ...rejection, outcome: "exception" },
		];

		await tail.tail([
			rejection,
			rejectionWithErrorLog,
			...failures,
		] as unknown as TraceItem[]);

		expect(warnLog).toHaveBeenCalledTimes(2);
		expect(warnLog).toHaveBeenNthCalledWith(
			2,
			expect.any(String),
			expect.objectContaining({
				status: 401,
				authRejectionCodes: ["missing_session"],
				logLevels: ["warn", "error"],
			}),
		);
		expect(errorLog).toHaveBeenCalledTimes(failures.length);
	});

	test("reports child errors with and without response metadata without leaking tenant content", async () => {
		const errorLog = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const tail = Object.assign(
			Object.create(TenantRuntimeFailureTail.prototype),
			{ ctx: { props: { slug: "tenant" } } },
		) as TenantRuntimeFailureTail;
		const event = {
			event: {
				request: { url: "https://tenant.cms.tedix.dev/private-secret" },
				response: { status: 503 },
			},
			exceptions: [
				{
					name: "TypeError",
					message: "credential-secret",
					stack:
						"TypeError: credential-secret\n    at render (src/page.ts:12:3)",
				},
			],
			logs: [
				{
					level: "error",
					message: "tenant-content-secret",
					errorInfo: [
						{
							name: "Error",
							message: "log-secret",
							stack: "Error: log-secret\n    at fetch (src/db.ts:7:2)",
						},
					],
				},
			],
			outcome: "ok",
			wallTime: 123,
		};
		const logOnly = { ...event, event: null, exceptions: [] };
		await tail.tail([logOnly, event] as unknown as TraceItem[]);
		const errorLogs = [{ name: "Error", frame: "fetch @ src/db.ts:7:2" }];
		expect(errorLog).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ status: undefined, errorLogs }),
		);
		expect(errorLog).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				tenant: "tenant",
				status: 503,
				exceptions: [{ name: "TypeError", frame: "render @ src/page.ts:12:3" }],
				errorLogs,
			}),
		);
		const output = JSON.stringify(errorLog.mock.calls);
		for (const secret of [
			"private-secret",
			"credential-secret",
			"tenant-content-secret",
			"log-secret",
		]) {
			expect(output).not.toContain(secret);
		}
	});
});

describe("CMS media bucket administration", () => {
	test("serves internal cleanup before active-site lookup", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(
				Response.json({
					success: true,
					result: { name: "bucket" },
					errors: [],
				}),
			),
		);
		const response = await cmsRuntime.fetch(
			new Request("https://tenant.cms.tedix.dev/_tedix/internal/media-bucket", {
				headers: { "X-Tedix-CMS-Internal-Auth": "internal-secret" },
			}),
			{
				ENVIRONMENT: "production",
				CF_ACCOUNT_ID: "account",
				CLOUDFLARE_R2_API_TOKEN: "r2-token",
				CMS_INTERNAL_AUTH_TOKEN: "internal-secret",
				// No PLATFORM_DB: tenant lookup would fail if it ran before cleanup.
			} as never,
			{} as never,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			success: true,
			exists: true,
		});
	});

	test("requires a valid creation or repair intent before any provider call", async () => {
		const identity = await mediaAdminSite();
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		expect((await provision(identity))?.status).toBe(400);
		expect((await provision(identity, "other"))?.status).toBe(400);
		expect((await provision(identity, "create"))?.status).toBe(503);
		expect(
			(await provision(await mediaAdminSite("paused"), "repair"))?.status,
		).toBe(409);
		expect(fetch).not.toHaveBeenCalled();
	});

	test.each(["create", "repair"])(
		"%s requires an exact site and readable D1 before provider work",
		async (intent) => {
			const site = await mediaAdminSite(
				intent === "create" ? "provisioning" : "active",
			);
			const fetch = vi.fn();
			vi.stubGlobal("fetch", fetch);
			expect((await provision({ slug: site.slug }, intent))?.status).toBe(400);
			expect(
				(await provision({ ...site, siteId: crypto.randomUUID() }, intent))
					?.status,
			).toBe(409);
			expect((await provision(site, intent, brokenD1))?.status).toBe(503);
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	test("creation holds the exact site permit until R2 returns", async () => {
		const identity = await mediaAdminSite("provisioning");
		let finish!: () => void;
		let created = false;
		const fetch = vi.fn(async (_input: string, init?: RequestInit) => {
			if (init?.method === "POST") {
				await new Promise<void>((resolve) => (finish = resolve));
				created = true;
				return Response.json({ success: true, result: {}, errors: [] });
			}
			if (created)
				return Response.json({
					success: true,
					result: { name: "bucket" },
					errors: [],
				});
			return missingBucket();
		});
		vi.stubGlobal("fetch", fetch);
		const pending = provision(identity, "create");
		await vi.waitFor(async () => {
			expect(fetch.mock.calls.at(-1)?.[1]?.method).toBe("POST");
			expect(
				(await getCmsRestoreFenceState(mediaAdminDb, identity)).inFlight,
			).toBe(1);
		});
		finish();
		expect(await (await pending)?.json()).toMatchObject({
			exists: true,
			created: true,
		});
		expect(
			(await getCmsRestoreFenceState(mediaAdminDb, identity)).inFlight,
		).toBe(0);
	});

	test.each([
		[
			"definite rejection",
			"create",
			0,
			() =>
				Response.json(
					{ success: false, result: null, errors: [{ message: "denied" }] },
					{ status: 403 },
				),
		],
		[
			"lost connection",
			"repair",
			1,
			() => {
				throw new Error("connection reset");
			},
		],
		["invalid JSON", "create", 1, () => new Response("incomplete JSON")],
		["unrecognized response", "create", 1, () => Response.json({})],
	] as const)(
		"%s during R2 %s leaves %i in-flight permit(s)",
		async (_reason, intent, inFlight, createResponse) => {
			const identity = await mediaAdminSite(
				intent === "create" ? "provisioning" : "active",
			);
			const fetch = vi.fn(async (_input: string, init?: RequestInit) =>
				init?.method === "POST" ? createResponse() : missingBucket(),
			);
			vi.stubGlobal("fetch", fetch);
			expect((await provision(identity, intent))?.status).toBe(502);
			expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
				true,
			);
			expect(
				await getCmsRestoreFenceState(mediaAdminDb, identity),
			).toMatchObject({
				inFlight,
			});
		},
	);

	test("repair permit drains provider work and a closed site denies another repair", async () => {
		const identity = await mediaAdminSite();
		let finish!: () => void;
		const fetch = vi.fn(async () => {
			await new Promise<void>((resolve) => (finish = resolve));
			return Response.json({ success: true, result: {}, errors: [] });
		});
		vi.stubGlobal("fetch", fetch);
		const pending = provision(identity, "repair");
		await vi.waitFor(async () => {
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(
				(await getCmsRestoreFenceState(mediaAdminDb, identity)).inFlight,
			).toBe(1);
		});
		const fence = { ...identity, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(mediaAdminDb, fence)).toBe(true);
		expect(await releaseCmsRestoreFence(mediaAdminDb, fence)).toBe(false);
		const denied = await provision(identity, "repair");
		expect(denied?.status).toBe(503);
		expect(denied?.headers.get("Cache-Control")).toBe("no-store");
		expect(fetch).toHaveBeenCalledTimes(1);
		finish();
		expect((await pending)?.status).toBe(200);
		expect(
			(await getCmsRestoreFenceState(mediaAdminDb, identity)).inFlight,
		).toBe(0);
		expect(await releaseCmsRestoreFence(mediaAdminDb, fence)).toBe(true);
	});

	test("provider failure releases repair permit while another site stays isolated", async () => {
		const identity = await mediaAdminSite();
		const other = await mediaAdminSite();
		const fence = { ...other, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(mediaAdminDb, fence)).toBe(true);
		const fetch = vi
			.fn()
			.mockResolvedValue(
				Response.json(
					{ success: false, result: null, errors: [{ message: "failed" }] },
					{ status: 500 },
				),
			);
		vi.stubGlobal("fetch", fetch);
		const failed = await provision(identity, "repair");
		expect(failed?.status).toBe(502);
		expect(
			(await getCmsRestoreFenceState(mediaAdminDb, identity)).inFlight,
		).toBe(0);
		const denied = await provision(other, "repair");
		expect(denied?.status).toBe(503);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(await releaseCmsRestoreFence(mediaAdminDb, fence)).toBe(true);
	});

	test("deletes the tenant media bucket with the runtime R2 credential", async () => {
		const { siteId, slug } = await mediaAdminSite("paused");
		await mediaAdminDeprovisionReceipt(siteId, slug);
		const fetch = vi.fn(async (input: string, init?: RequestInit) => {
			if (input.endsWith("/objects?per_page=1000"))
				return Response.json({ success: true, result: [], errors: [] });
			return Response.json({ success: true, result: {}, errors: [] });
		});
		vi.stubGlobal("fetch", fetch);
		const response = await mediaRequest({ slug, siteId, method: "DELETE" });
		expect(await response?.json()).toMatchObject({
			success: true,
			deleted: true,
		});
		expect(
			fetch.mock.calls.find(([, init]) => init?.method === "DELETE")?.[1]
				?.headers,
		).toMatchObject({ Authorization: "Bearer r2-token" });
	});
});

describe("CMS deprovisioning", () => {
	test("media deletion requires internal auth, the exact site and its running receipt", async () => {
		const site = await mediaAdminSite("paused");
		const { slug, siteId } = site;
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const remove = async (options: Parameters<typeof adminArgs>[1]) =>
			(await mediaRequest({ ...site, method: "DELETE", ...options }))?.status;
		expect(await remove({ token: "" })).toBe(401);
		expect(await remove({ siteId: undefined })).toBe(400);
		expect(await remove({ siteId: crypto.randomUUID() })).toBe(409);
		expect(await remove({})).toBe(409);
		expect(await remove({ platformDb: brokenD1 })).toBe(503);
		await mediaAdminDeprovisionReceipt(siteId, "different-slug");
		expect(await remove({})).toBe(409);
		await mediaAdminD1
			.prepare(
				"UPDATE cms_deprovision_operations SET slug = ?, status = 'queued' WHERE id = ?",
			)
			.bind(slug, siteId)
			.run();
		expect(await remove({})).toBe(409);
		expect(fetch).not.toHaveBeenCalled();
	});

	test("preserves tenant data until an authorized request has a running receipt", async () => {
		const site = await mediaAdminSite("paused");
		const stub = await seedTenantStorage(
			`
			CREATE TABLE parent (id INTEGER PRIMARY KEY);
			CREATE TABLE child (parent_id INTEGER REFERENCES parent(id));
			INSERT INTO parent VALUES (1);
			INSERT INTO child VALUES (1);
		`,
			site.slug,
		);
		const remove = (token?: string) =>
			databaseDeprovisionAdminResponse(
				adminArgs("database-runtime/deprovision", {
					...site,
					method: "DELETE",
					token,
					stub,
				}),
			);
		const tables = () =>
			runInDurableObject(stub, (_instance, state) =>
				state.storage.sql
					.exec(
						"SELECT name FROM sqlite_master WHERE name IN ('parent', 'child') ORDER BY name",
					)
					.toArray(),
			);
		expect((await remove(""))?.status).toBe(401);
		expect((await remove())?.status).toBe(409);
		expect(await tables()).toEqual([{ name: "child" }, { name: "parent" }]);
		await mediaAdminDeprovisionReceipt(site.siteId, site.slug);
		expect(await (await remove())?.json()).toMatchObject({
			deletedStorage: true,
		});
		expect(await tables()).toEqual([]);
	});

	test.each([
		["schema-diagnostic", databaseSchemaDiagnosticResponse],
		["storage", databaseStorageAdminResponse],
	] as const)(
		"%s checks authorization before reading and omits tenant content",
		async (path, handler) => {
			const query = vi.fn().mockResolvedValue({
				rows: [{ name: "ec_posts", content: "private-value" }],
			});
			const args = adminArgs(`database-runtime/${path}`, { stub: { query } });
			const denied = await handler({ ...args, request: new Request(args.url) });
			expect(denied?.status).toBe(401);
			expect(query).not.toHaveBeenCalled();
			const response = await handler(args);
			expect(response?.status).toBe(200);
			const body = await response!.json();
			expect(JSON.stringify(body)).not.toContain("private-value");
			if (path === "storage") {
				expect(body).toMatchObject({ storageState: "present" });
				query.mockResolvedValueOnce({ rows: [] });
				const empty = await handler(args);
				expect(await empty?.json()).toMatchObject({ storageState: "missing" });
			}
		},
	);

	test("captures a primary bookmark only for existing CMS storage and an active bundle", async () => {
		const captureRecoveryBookmark = vi.fn().mockResolvedValue("bookmark-1");
		const bundle = { slug: "tenant", version: 84, etag: "bundle-etag" };
		const readCurrentBundle = vi.fn().mockResolvedValue(bundle);
		const args = {
			...adminArgs("database-runtime/recovery-bookmark", {
				method: "POST",
				stub: { captureRecoveryBookmark },
			}),
			siteId: "site-1",
			bundle,
			readCurrentBundle,
		};
		const denied = await databaseRecoveryBookmarkAdminResponse({
			...args,
			request: new Request(args.url, { method: "POST" }),
		});
		expect(denied?.status).toBe(401);
		const wrongBundle = await databaseRecoveryBookmarkAdminResponse({
			...args,
			bundle: { ...bundle, slug: "other" } as never,
		});
		expect(wrongBundle?.status).toBe(409);
		expect(captureRecoveryBookmark).not.toHaveBeenCalled();
		const captured = await databaseRecoveryBookmarkAdminResponse(args);
		expect(captured?.status).toBe(200);
		expect(captured?.headers.get("Cache-Control")).toBe("no-store");
		expect(await captured?.json()).toMatchObject({
			ok: true,
			siteId: "site-1",
			slug: "tenant",
			bundle: { version: 84, etag: "bundle-etag" },
			bookmark: "bookmark-1",
		});
		for (const changedBundle of [
			null,
			{ ...bundle, etag: "replacement-etag" },
		]) {
			readCurrentBundle.mockResolvedValueOnce(changedBundle);
			const raced = await databaseRecoveryBookmarkAdminResponse(args);
			expect(raced?.status).toBe(409);
			expect(raced?.headers.get("Cache-Control")).toBe("no-store");
		}
		captureRecoveryBookmark.mockResolvedValueOnce(null);
		const missing = await databaseRecoveryBookmarkAdminResponse(args);
		expect(missing?.status).toBe(409);
	});

	test("recovery bundle lookup rejects duplicate active rows", async () => {
		await mediaAdminD1.exec(
			`
CREATE TABLE tenant_bundles (id TEXT PRIMARY KEY, slug TEXT, version INTEGER, r2_prefix TEXT, main_module TEXT, etag TEXT, modules_json TEXT, source_revision TEXT, is_active INTEGER, created_at TEXT, deployed_at TEXT, deployed_by TEXT, summary TEXT);
INSERT INTO tenant_bundles (id, slug, version, etag, is_active) VALUES ('old', 'tenant', 83, 'old', 1), ('new', 'tenant', 84, 'new', 1);
		`.trim(),
		);
		const lookup = () =>
			lookupUniqueRecoveryBundle(workerEnv as never, "tenant");
		expect(await lookup()).toBeNull();
		await mediaAdminD1.exec(
			"UPDATE tenant_bundles SET is_active = 0 WHERE id = 'old'",
		);
		expect(await lookup()).toEqual({
			slug: "tenant",
			version: 84,
			etag: "new",
		});
	});

	test("does not resolve an active site or touch a Durable Object for a public bookmark request", async () => {
		const idFromName = vi.fn();
		const response = await cmsRuntime.fetch(
			new Request(
				"https://tenant.cms.tedix.dev/_tedix/internal/database-runtime/recovery-bookmark",
				{ method: "POST" },
			),
			{
				ENVIRONMENT: "production",
				CF_ACCOUNT_ID: "account",
				CLOUDFLARE_R2_API_TOKEN: "r2-token",
				CMS_INTERNAL_AUTH_TOKEN: "internal-secret",
				DB_DO: { idFromName },
				// No PLATFORM_DB: authentication must run before site lookup.
			} as never,
			{} as never,
		);
		expect(response.status).toBe(401);
		expect(idFromName).not.toHaveBeenCalled();
	});

	test("a bookmark requires CMS storage, including a site with only options", async () => {
		const stub = await seedTenantStorage("CREATE TABLE unrelated (id TEXT)");
		expect(await stub.captureRecoveryBookmark()).toBeNull();
		await runInDurableObject(stub, (_instance, state) => {
			state.storage.sql.exec("CREATE TABLE options (name TEXT)");
		});
		expect(await stub.captureRecoveryBookmark()).toEqual(expect.any(String));
	});

	test.each([
		["captureRecoveryBookmark", "primary-bookmark"],
		[
			"captureRecoverySnapshot",
			{ bookmark: "primary-bookmark", databaseDigest: "a".repeat(64) },
		],
		["deleteTenantData", undefined],
	] as const)(
		"%s runs on the primary, never on the replica",
		async (rpc, result) => {
			const forward = vi.fn().mockResolvedValue(result);
			const replica = {
				ctx: { storage: { primary: { [rpc]: forward } } },
			} as unknown as EmDashDB;
			const method: (this: EmDashDB) => Promise<unknown> =
				EmDashDB.prototype[rpc];
			expect(await method.call(replica)).toEqual(result);
			expect(forward).toHaveBeenCalledOnce();
		},
	);

	test("recovery snapshot couples synchronous full digest to bookmark within one block", async () => {
		const events: string[] = [];
		const stub = await seedTenantStorage(
			"CREATE TABLE ec_posts (id INTEGER); INSERT INTO ec_posts VALUES (1)",
		);
		const snapshot = await runInDurableObject(stub, (_instance, state) => {
			const sql = state.storage.sql;
			return EmDashDB.prototype.captureRecoverySnapshot.call({
				ctx: {
					storage: {
						sql: {
							get databaseSize() {
								events.push("digest");
								return sql.databaseSize;
							},
							exec: sql.exec.bind(sql),
						},
						getCurrentBookmark: async () => {
							events.push("bookmark");
							return "bookmark-1";
						},
					},
					blockConcurrencyWhile: async (run: () => Promise<unknown>) => {
						events.push("block-enter");
						const result = await run();
						events.push("block-leave");
						return result;
					},
				},
			} as unknown as EmDashDB);
		});
		expect(snapshot).toEqual({
			bookmark: "bookmark-1",
			databaseDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(events.join(" ")).toMatch(
			/^block-enter (digest )+bookmark block-leave$/,
		);
	});

	test("snapshot failure returns from concurrency block before throwing", async () => {
		const failure = new Error("database too large");
		let callbackRejected = false;
		const blockConcurrencyWhile = vi.fn(async (run: () => Promise<unknown>) => {
			try {
				return await run();
			} catch (error) {
				callbackRejected = true;
				throw error;
			}
		});
		const object = {
			ctx: {
				storage: {
					sql: {
						exec: () => {
							throw failure;
						},
					},
				},
				blockConcurrencyWhile,
			},
		} as unknown as EmDashDB;
		await expect(
			EmDashDB.prototype.captureRecoverySnapshot.call(object),
		).rejects.toBe(failure);
		expect(callbackRejected).toBe(false);
		expect(blockConcurrencyWhile).toHaveBeenCalledOnce();
	});

	test("reads only content tables that exist in tenant storage", async () => {
		const stub = await seedTenantStorage(`
			CREATE TABLE ec_posts (id INTEGER);
			CREATE TABLE users (email TEXT);
			WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ids WHERE n < 100)
			INSERT INTO ec_posts SELECT n FROM ids;
			INSERT INTO users VALUES ('private@example.test');
		`);
		const read = (search: string, token?: string) =>
			databaseContentRowsAdminResponse(
				adminArgs("database-runtime/content-rows" + search, {
					token,
					stub,
				}),
			);
		expect((await read("", "wrong"))?.status).toBe(401);
		expect(await (await read(""))?.json()).toMatchObject({
			tables: { ec_posts: 100, users: 1 },
		});
		expect((await read("?table=users"))?.status).toBe(404);
		expect((await read("?table=ec_missing"))?.status).toBe(404);
		const page = await read("?table=ec_posts&offset=20&limit=500");
		expect(await page?.json()).toMatchObject({
			table: "ec_posts",
			rows: Array.from({ length: 50 }, (_, index) => ({ id: index + 21 })),
		});
	});

	test("rewinds an emptied tenant object to before its finished deprovision", async () => {
		const slug = `recover-${crypto.randomUUID().slice(0, 8)}`;
		let rows: unknown[] = [];
		const restoreTenantDataAt = vi.fn(async () => {
			rows = [{ name: "ec_posts" }];
			throw new Error("Durable Object reset");
		});
		const recover = (token?: string) =>
			databaseRecoverAdminResponse(
				adminArgs("database-runtime/recover-deleted", {
					slug,
					method: "POST",
					token,
					stub: { restoreTenantDataAt, query: async () => ({ rows }) },
				}),
			);
		expect((await recover("wrong"))?.status).toBe(401);
		// No finished deprovision: nothing to undo.
		expect((await recover())?.status).toBe(409);
		await mediaAdminD1
			.prepare(
				"INSERT INTO cms_deprovision_operations (id, organization_id, slug, status, created_at) VALUES (?, ?, ?, 'succeeded', '2026-01-02 03:04:05')",
			)
			.bind(crypto.randomUUID(), "test-org", slug)
			.run();
		const recovered = await recover();
		expect(recovered?.status).toBe(200);
		expect(await recovered?.json()).toMatchObject({
			restoredTo: "2026-01-02T03:03:05.000Z",
			storageState: "present",
		});
		expect(restoreTenantDataAt).toHaveBeenCalledExactlyOnceWith(
			Date.UTC(2026, 0, 2, 3, 3, 5),
		);
		// Content is back, so a second call must not rewind it again.
		expect((await recover())?.status).toBe(409);
		expect(restoreTenantDataAt).toHaveBeenCalledOnce();
	});
});

describe("CMS origin route policy", () => {
	test("keeps signed previews on the tenant origin while ordinary pages redirect", () => {
		const env = { ENVIRONMENT: "production" } as unknown as Parameters<
			typeof shouldRedirectCmsOriginRequest
		>[2];
		const org = { publicSiteUrl: "https://tedix.dev" } as Parameters<
			typeof shouldRedirectCmsOriginRequest
		>[3];
		const root = new URL("https://tedix-landing.cms.tedix.dev/");
		const redirects = (url: URL, method = "GET") =>
			shouldRedirectCmsOriginRequest(
				new Request(url, { method }),
				url,
				env,
				org,
			);
		expect(redirects(root)).toBe(true);
		expect(redirects(root, "HEAD")).toBe(true);
		expect(redirects(new URL("?_preview=signed.token", root))).toBe(false);
		expect(redirects(new URL(org.publicSiteUrl))).toBe(false);
	});
});

describe("missing tenant routes", () => {
	const redirect = (location: string, status = 302) =>
		new Response(null, { status, headers: { Location: location } });
	const get = new Request("https://tedix.dev/missing");

	test("serves the tenant /404 redirect in place", () => {
		expect(isSoftNotFound(redirect("/404"), get)).toBe(true);
		expect(isSoftNotFound(redirect("https://tedix.dev/404"), get)).toBe(true);
	});

	test("leaves real redirects and non-GET requests alone", () => {
		expect(isSoftNotFound(redirect("/posts/"), get)).toBe(false);
		expect(isSoftNotFound(redirect("https://other.example/404"), get)).toBe(
			false,
		);
		expect(isSoftNotFound(new Response("ok"), get)).toBe(false);
		expect(
			isSoftNotFound(
				redirect("/404"),
				new Request("https://tedix.dev/missing", { method: "POST" }),
			),
		).toBe(false);
	});
});

describe("Durable Object database runtime", () => {
	test("classifies bundle adapters from the compiled emdash config", () => {
		// Shape Astro emits for `virtual:emdash/config` in live tenant bundles.
		const classify = (js: string) =>
			detectBundleDatabaseAdapter({ "chunks/config.mjs": { js } }).adapter;
		expect(
			classify(
				'var config_default = {"database":{"config":{"binding":"DB_DO"}}};',
			),
		).toBe("durableObjects");
		expect(
			classify(
				'var config_default = {"database":{"entrypoint":"@emdash-cms/cloudflare/db/d1"}};',
			),
		).toBe("d1");
		expect(classify("export {};")).toBe("unknown");
	});

	test("admin diagnostic reports the active bundle adapter", async () => {
		const dependencies = {
			async lookupActiveBundle() {
				return { r2Prefix: "tenant/v1/" } as never;
			},
			async loadBundleModules() {
				return {
					mainModule: "entry.mjs",
					modules: {
						"entry.mjs": { js: '{ "database": { "entrypoint": "do-sql" } }' },
					},
				};
			},
		} satisfies DatabaseRuntimeAdminDependencies;
		const response = await databaseRuntimeAdminResponse(
			adminArgs("database-runtime"),
			dependencies,
		);
		expect(response?.status).toBe(200);
		expect(await response?.json()).toMatchObject({
			activeBundle: { databaseAdapter: "durableObjects" },
		});

		const post = await databaseRuntimeAdminResponse(
			adminArgs("database-runtime", { method: "POST" }),
			dependencies,
		);
		expect(post?.status).toBe(405);
	});

	function tenantDatabase(stub: object): TenantEmDashDB {
		return Object.assign(Object.create(TenantEmDashDB.prototype), {
			ctx: {
				props: {
					name: "tenant",
					siteId: "site-1",
					slug: "tenant",
					restoreEpoch: 0,
				},
			},
			env: { DB_DO: { get: () => stub, idFromName: (name: string) => name } },
		});
	}

	test("TenantEmDashDB samples complete diagnostic pairs without query values", async () => {
		const sample = vi
			.spyOn(Math, "random")
			.mockReturnValueOnce(0)
			.mockReturnValue(0.5);
		const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
		const entrypoint = tenantDatabase({
			queryWithRestorePermit: async () => ({ rows: [] }),
			batchQueryWithRestorePermit: async () => [],
		});
		const sql = "SELECT value FROM \"options\" WHERE name = 'private-value'";

		await entrypoint.query(sql, ["private-param"]);
		sample.mockReturnValueOnce(0);
		await entrypoint.batchQuery([{ sql, params: ["private-param"] }]);
		expect(info.mock.calls.map(([message]) => message)).toEqual([
			expect.stringContaining("query entered"),
			expect.stringContaining("query resolved"),
			expect.stringContaining("batch entered"),
			expect.stringContaining("batch resolved"),
		]);
		const logged = JSON.stringify(info.mock.calls);
		expect(logged).not.toContain("private-value");
		expect(logged).not.toContain("private-param");
		info.mockImplementation(() => {
			throw new Error("log sink unavailable");
		});
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		sample.mockReturnValueOnce(0);
		await entrypoint.query("SELECT 1");
	});

	test("TenantEmDashDB retries a stalled SELECT RPC once", async () => {
		vi.useFakeTimers();
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const query = vi
			.fn()
			.mockImplementationOnce(() => new Promise(() => undefined))
			.mockResolvedValue({ rows: [{ value: 1 }] });
		const db = tenantDatabase({ queryWithRestorePermit: query });
		const result = db.query("SELECT 1");
		await vi.advanceTimersByTimeAsync(4_000);
		await expect(result).resolves.toEqual({ rows: [{ value: 1 }] });
		expect(query).toHaveBeenCalledTimes(2);
	});

	test("TenantEmDashDB bounds a stalled SELECT batch and rejects a second stall", async () => {
		vi.useFakeTimers();
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const batchQuery = vi
			.fn()
			.mockImplementation(() => new Promise(() => undefined));
		const db = tenantDatabase({ batchQueryWithRestorePermit: batchQuery });
		const result = db.batchQuery([{ sql: "SELECT 1" }]);
		const assertion = expect(result).rejects.toThrow(
			"Tenant database read RPC timed out",
		);
		await vi.advanceTimersByTimeAsync(8_000);
		await assertion;
		expect(batchQuery).toHaveBeenCalledTimes(2);
	});

	test("TenantEmDashDB does not retry writes or mixed batches", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const query = vi.fn().mockRejectedValue(new Error("write failed"));
		const batchQuery = vi.fn().mockRejectedValue(new Error("batch failed"));
		const db = tenantDatabase({
			queryWithRestorePermit: query,
			batchQueryWithRestorePermit: batchQuery,
		});
		await expect(db.query("INSERT INTO entries VALUES (1)")).rejects.toThrow(
			"write failed",
		);
		await expect(
			db.batchQuery([
				{ sql: "SELECT 1" },
				{ sql: "UPDATE entries SET value = 2" },
			]),
		).rejects.toThrow("batch failed");
		expect(query).toHaveBeenCalledTimes(1);
		expect(batchQuery).toHaveBeenCalledTimes(1);
	});
});

describe("sitemap canonical paths", () => {
	test("preserves authoritative native canonicals with mixed slash conventions", () => {
		const native =
			'<urlset><url><loc>https://personal.example/writing/</loc><xhtml:link href="https://personal.example/blog/skills"/></url></urlset>';
		expect(canonicalizeSitemapUrls(native, false, true)).toBe(native);
		expect(canonicalizeSitemapUrls(native, true, true)).toBe(native);
	});
	const xml =
		'<urlset><url><loc>https://tedix.dev/de/</loc><xhtml:link href="https://tedix.dev/es"/><image:loc>https://tedix.dev/logo.png</image:loc></url><url><loc>https://tedix.dev/</loc></url></urlset>';
	test("site overrides and template defaults produce canonical links without changing assets or root", () => {
		const domains = { MARKETING_DOMAINS: "landing.example" };
		const marketing = {
			templateSlug: "marketing",
			publicSiteUrl: "https://landing.example",
		};
		const blog = {
			templateSlug: "tedix",
			publicSiteUrl: "https://blog.example",
		};
		const sitemap = (site: Parameters<typeof sitemapUsesTrailingSlash>[0]) =>
			canonicalizeSitemapUrls(xml, sitemapUsesTrailingSlash(site, domains));
		const slashless = xml.replace(
			"https://tedix.dev/de/",
			"https://tedix.dev/de",
		);
		const trailing = xml.replace(
			'href="https://tedix.dev/es"',
			'href="https://tedix.dev/es/"',
		);
		expect(sitemap(marketing)).toBe(slashless);
		expect(sitemap(blog)).toBe(trailing);
		expect(sitemap({ ...marketing, sitemapTrailingSlash: true })).toBe(
			trailing,
		);
		expect(sitemap({ ...blog, sitemapTrailingSlash: false })).toBe(slashless);
	});
});
