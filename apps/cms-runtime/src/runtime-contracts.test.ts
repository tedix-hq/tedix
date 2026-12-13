vi.mock("@tedix/db/queries/site-routing", () => ({
	getSiteRoutingPolicy: vi.fn(async () => null),
}));
import { env as workerEnv } from "cloudflare:workers";
import {
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import {
	closeCmsRestoreFence,
	getCmsRestoreFenceState,
	releaseCmsRestoreFence,
} from "@tedix/db/queries/cms-restore-fences";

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
} from "./tenant-entrypoint";
import {
	databaseContentRowsAdminResponse,
	databaseDeprovisionAdminResponse,
	databaseRecoverAdminResponse,
	databaseStorageAdminResponse,
	databaseRecoveryBookmarkAdminResponse,
	databaseSchemaDiagnosticResponse,
	mediaBucketAdminResponse,
} from "./database-admin";
import { cmsRecoveryAdminResponse } from "./recovery-admin";

import {
	canonicalizeSitemapUrls,
	sitemapUsesTrailingSlash,
	shouldRedirectCmsOriginRequest,
	isSoftNotFound,
} from "./public-proxy";
import { EmDashDB } from "./emdash-db";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const mediaAdminD1 = (workerEnv as unknown as { PLATFORM_DB: D1Database })
	.PLATFORM_DB;
const mediaAdminDb = createDbQueryClient(mediaAdminD1);

beforeAll(async () => {
	await mediaAdminD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_sites (id TEXT PRIMARY KEY, organization_id TEXT, slug TEXT NOT NULL UNIQUE, name TEXT, description TEXT, status TEXT NOT NULL, restore_epoch INTEGER NOT NULL DEFAULT 0, canonical_url TEXT, custom_domain TEXT, public_path_prefix TEXT, template_slug TEXT, config TEXT, mcp_app_id TEXT, authoring_app_id TEXT, created_at TEXT, updated_at TEXT)",
		)
		.run();
	await mediaAdminD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_restore_fences (site_id TEXT PRIMARY KEY, slug TEXT NOT NULL, generation TEXT NOT NULL, capture_id TEXT NOT NULL, restore_epoch INTEGER, closed_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))",
		)
		.run();
	await mediaAdminD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_deprovision_operations (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, slug TEXT NOT NULL, authoring_app_id TEXT, status TEXT NOT NULL DEFAULT 'queued', stage TEXT NOT NULL DEFAULT 'queued', deleted TEXT NOT NULL DEFAULT '[]', errors TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP), updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))",
		)
		.run();
	await mediaAdminD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_restore_permits (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, slug TEXT NOT NULL, restore_epoch INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, entered_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))",
		)
		.run();
	await mediaAdminD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_capture_cron_pauses (site_id TEXT PRIMARY KEY, slug TEXT NOT NULL, capture_id TEXT NOT NULL, expires_at_unix INTEGER NOT NULL, drained_at_unix INTEGER)",
		)
		.run();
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
	const url = new URL(
		`https://${identity.slug}.cms.tedix.dev/_tedix/internal/database-runtime/recovery-captures`,
	);
	url.searchParams.set("siteId", identity.siteId);
	url.searchParams.set("captureId", captureId);
	return {
		prefix,
		storage,
		objects,
		args: {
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
			request: new Request(url, {
				method: "DELETE",
				headers: { "X-Tedix-CMS-Internal-Auth": "internal-secret" },
			}),
			slug: identity.slug,
			url,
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

	test("a closed restore fence denies purge before any recovery storage read", async () => {
		const identity = await mediaAdminSite();
		// A real close requires an active site; archive it only after close.
		const fence = {
			...identity,
			generation: crypto.randomUUID(),
			captureId: crypto.randomUUID(),
		};
		expect(await closeCmsRestoreFence(mediaAdminDb, fence)).toBe(true);
		await mediaAdminD1
			.prepare("UPDATE cms_sites SET status = 'paused' WHERE id = ?")
			.bind(identity.siteId)
			.run();
		const harness = recoveryPurgeArgs(identity);
		const denied = await cmsRecoveryAdminResponse(harness.args);
		expect(denied?.status).toBe(409);
		expect(harness.storage.get).not.toHaveBeenCalled();
		expect(harness.storage.delete).not.toHaveBeenCalled();
		expect(await releaseCmsRestoreFence(mediaAdminDb, fence)).toBe(true);
	});

	test("unavailable D1 denies purge before any recovery storage read", async () => {
		const identity = await mediaAdminSite();
		const harness = recoveryPurgeArgs(identity, { platformDb: brokenD1 });
		const denied = await cmsRecoveryAdminResponse(harness.args);
		expect(denied?.status).toBe(503);
		expect(harness.storage.get).not.toHaveBeenCalled();
		expect(harness.storage.delete).not.toHaveBeenCalled();
	});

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
		for (const intent of [undefined, "other"]) {
			expect((await provision(identity, intent))?.status).toBe(400);
		}
		expect((await provision(identity, "create"))?.status).toBe(503);
		expect(
			(await provision(await mediaAdminSite("paused"), "repair"))?.status,
		).toBe(409);
		const missing = { slug: "missing", siteId: crypto.randomUUID() };
		expect((await provision(missing, "repair"))?.status).toBe(409);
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
		const inspected = await mediaRequest({ slug: identity.slug });
		expect(await inspected?.json()).toMatchObject({ exists: false });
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

	test("definite creation failure releases the permit", async () => {
		const identity = await mediaAdminSite("provisioning");
		const fetch = vi.fn(async (_input: string, init?: RequestInit) =>
			init?.method === "POST"
				? Response.json(
						{ success: false, result: null, errors: [{ message: "denied" }] },
						{ status: 403 },
					)
				: missingBucket(),
		);
		vi.stubGlobal("fetch", fetch);
		const failed = await provision(identity, "create");
		expect(failed?.status).toBe(502);
		expect(fetch).toHaveBeenCalledTimes(3);
		expect(
			(await getCmsRestoreFenceState(mediaAdminDb, identity)).inFlight,
		).toBe(0);
	});

	test.each([
		["create", "transport"],
		["create", "invalid-json"],
		["create", "invalid-shape"],
		["repair", "transport"],
	])(
		"%s retains the site permit after an uncertain R2 outcome (%s)",
		async (intent, outcome) => {
			const identity = await mediaAdminSite(
				intent === "create" ? "provisioning" : "active",
			);
			const fetch = vi.fn(async (_input: string, init?: RequestInit) => {
				if (init?.method === "POST") {
					if (outcome === "transport") throw new Error("connection reset");
					if (outcome === "invalid-shape") return Response.json({});
					return new Response("incomplete JSON", { status: 200 });
				}
				return missingBucket();
			});
			vi.stubGlobal("fetch", fetch);
			const failed = await provision(identity, intent);
			expect(failed?.status).toBe(502);
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(
				(await getCmsRestoreFenceState(mediaAdminDb, identity)).inFlight,
			).toBe(1);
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

	test("rejects requests without internal authorization", async () => {
		const response = await mediaRequest({ token: "" });
		expect(response?.status).toBe(401);
	});

	test("empties and deletes a tenant media bucket with the runtime R2 credential", async () => {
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
	test.each(["media-bucket", "database-runtime/deprovision"])(
		"%s requires internal authorization, an exact site and a running receipt before deletion",
		async (path) => {
			const { slug, siteId } = await mediaAdminSite("paused");
			const fetch = vi.fn();
			vi.stubGlobal("fetch", fetch);
			const deleteTenantData = vi.fn();
			const remove = async (
				id?: string,
				platformDb = mediaAdminD1,
				token = "internal-secret",
			) => {
				const options = {
					slug,
					siteId: id,
					method: "DELETE",
					platformDb,
					token,
					stub: { deleteTenantData },
				};
				const response =
					path === "media-bucket"
						? await mediaRequest(options)
						: await databaseDeprovisionAdminResponse(adminArgs(path, options));
				return response?.status;
			};
			expect(await remove(siteId, mediaAdminD1, "")).toBe(401);
			expect(await remove()).toBe(400);
			expect(await remove(crypto.randomUUID())).toBe(409);
			expect(await remove(siteId)).toBe(409);
			expect(await remove(siteId, brokenD1)).toBe(503);
			await mediaAdminDeprovisionReceipt(siteId, "different-slug");
			expect(await remove(siteId)).toBe(409);
			await mediaAdminD1
				.prepare(
					"UPDATE cms_deprovision_operations SET slug = ?, status = 'queued' WHERE id = ?",
				)
				.bind(slug, siteId)
				.run();
			expect(await remove(siteId)).toBe(409);
			expect(deleteTenantData).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	test("deletes the tenant database with a running receipt", async () => {
		const site = await mediaAdminSite("paused");
		await mediaAdminDeprovisionReceipt(site.siteId, site.slug);
		const deleteTenantData = vi.fn();
		const response = await databaseDeprovisionAdminResponse(
			adminArgs("database-runtime/deprovision", {
				...site,
				method: "DELETE",
				stub: { deleteTenantData },
			}),
		);
		expect(await response?.json()).toMatchObject({ deletedStorage: true });
		expect(deleteTenantData).toHaveBeenCalledOnce();
	});

	test.each([
		["schema-diagnostic", databaseSchemaDiagnosticResponse],
		["storage", databaseStorageAdminResponse],
	] as const)(
		"%s checks authorization before reading and omits tenant content",
		async (path, handler) => {
			const query = vi
				.fn()
				.mockResolvedValue({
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
		readCurrentBundle.mockResolvedValueOnce({
			...bundle,
			etag: "replacement-etag",
		});
		const raced = await databaseRecoveryBookmarkAdminResponse(args);
		expect(raced?.status).toBe(409);
		expect(raced?.headers.get("Cache-Control")).toBe("no-store");
		readCurrentBundle.mockResolvedValueOnce(null);
		const duplicateAfterCapture =
			await databaseRecoveryBookmarkAdminResponse(args);
		expect(duplicateAfterCapture?.status).toBe(409);
		captureRecoveryBookmark.mockResolvedValueOnce(null);
		const missing = await databaseRecoveryBookmarkAdminResponse(args);
		expect(missing?.status).toBe(409);
	});

	test("recovery bundle lookup rejects duplicate active rows", async () => {
		const row = (version: number, etag: string, isActive: number) => [
			`bundle-${version}`,
			"tenant",
			version,
			`r2/tenant/v${version}`,
			"index.mjs",
			etag,
			"{}",
			null,
			isActive,
			"2026-11-28T00:00:00.000Z",
			"2026-11-28T00:00:00.000Z",
			null,
			null,
		];
		const raw = vi
			.fn()
			.mockResolvedValueOnce([row(83, "old", 1), row(84, "new", 1)])
			.mockResolvedValueOnce([row(83, "old", 0), row(84, "new", 1)]);
		const env = {
			PLATFORM_DB: { prepare: () => ({ bind: () => ({ raw }) }) },
			TENANT_BUNDLES: {},
		};
		expect(await lookupUniqueRecoveryBundle(env as never, "tenant")).toBeNull();
		expect(await lookupUniqueRecoveryBundle(env as never, "tenant")).toEqual({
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

	test("the recovery bookmark RPC forwards replicas and refuses empty primary storage", async () => {
		const primary = vi.fn().mockResolvedValue("primary-bookmark");
		const replicaBookmark =
			await EmDashDB.prototype.captureRecoveryBookmark.call({
				ctx: { storage: { primary: { captureRecoveryBookmark: primary } } },
			} as unknown as EmDashDB);
		expect(replicaBookmark).toBe("primary-bookmark");
		const getCurrentBookmark = vi.fn().mockResolvedValue("primary-bookmark");
		const exec = vi
			.fn()
			.mockReturnValueOnce({ toArray: () => [] })
			.mockReturnValueOnce({
				toArray: () => [{ name: "ec_posts" }],
			})
			.mockReturnValueOnce({
				toArray: () => [{ name: "options" }],
			});
		const object = {
			ctx: { storage: { sql: { exec }, getCurrentBookmark } },
		} as unknown as EmDashDB;
		expect(
			await EmDashDB.prototype.captureRecoveryBookmark.call(object),
		).toBeNull();
		expect(getCurrentBookmark).not.toHaveBeenCalled();
		expect(await EmDashDB.prototype.captureRecoveryBookmark.call(object)).toBe(
			"primary-bookmark",
		);
		expect(await EmDashDB.prototype.captureRecoveryBookmark.call(object)).toBe(
			"primary-bookmark",
		);
		expect(getCurrentBookmark).toHaveBeenCalledTimes(2);
		expect(exec.mock.calls[0]?.[0]).toContain("'options'");
	});

	test("recovery snapshot forwards the entire SQLite and bookmark read to primary", async () => {
		const snapshot = {
			bookmark: "primary-bookmark",
			databaseDigest: "a".repeat(64),
		};
		const primary = vi.fn().mockResolvedValue(snapshot);
		const blockConcurrencyWhile = vi.fn();
		const result = await EmDashDB.prototype.captureRecoverySnapshot.call({
			ctx: {
				storage: { primary: { captureRecoverySnapshot: primary } },
				blockConcurrencyWhile,
			},
		} as unknown as EmDashDB);
		expect(result).toEqual(snapshot);
		expect(primary).toHaveBeenCalledOnce();
		expect(blockConcurrencyWhile).not.toHaveBeenCalled();
	});

	test("recovery snapshot couples synchronous full digest to bookmark within one block", async () => {
		const events: string[] = [];
		const rows = (items: Array<Record<string, unknown>>) => ({
			[Symbol.iterator]: () => items[Symbol.iterator](),
			toArray: () => items,
		});
		const sql = {
			databaseSize: 1024,
			exec(statement: string) {
				if (statement.includes("LIMIT 1")) return rows([{ name: "ec_posts" }]);
				if (statement.startsWith("SELECT type, name, tbl_name, sql")) {
					events.push("digest");
					return rows([
						{
							type: "table",
							name: "ec_posts",
							tbl_name: "ec_posts",
							sql: "CREATE TABLE ec_posts (id TEXT)",
						},
					]);
				}
				if (statement === 'SELECT * FROM "ec_posts"')
					return rows([{ id: "post-1" }]);
				throw new Error(`Unexpected SQL: ${statement}`);
			},
		};
		const blockConcurrencyWhile = vi.fn(async (run: () => Promise<unknown>) => {
			events.push("block-enter");
			const result = await run();
			events.push("block-leave");
			return result;
		});
		const getCurrentBookmark = vi.fn(async () => {
			events.push("bookmark");
			return "bookmark-1";
		});
		const object = {
			ctx: {
				storage: { sql, getCurrentBookmark },
				blockConcurrencyWhile,
			},
		} as unknown as EmDashDB;
		const snapshot =
			await EmDashDB.prototype.captureRecoverySnapshot.call(object);
		expect(snapshot).toEqual({
			bookmark: "bookmark-1",
			databaseDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(events).toEqual([
			"block-enter",
			"digest",
			"bookmark",
			"block-leave",
		]);
		expect(blockConcurrencyWhile).toHaveBeenCalledOnce();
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
		const query = vi.fn(async (sql: string, params?: unknown[]) => {
			if (sql.includes("sqlite_master"))
				return {
					rows: [{ name: "ec_posts" }, { name: "media" }, { name: "users" }],
				};
			if (sql.includes("count(*)")) return { rows: [{ n: 3 }] };
			if (sql.includes('"ec_posts"'))
				return { rows: [{ id: "post-1", params }] };
			throw new Error("Unexpected content table");
		});
		const read = (search: string, token?: string) =>
			databaseContentRowsAdminResponse(
				adminArgs("database-runtime/content-rows" + search, {
					token,
					stub: { query },
				}),
			);
		expect((await read("", "wrong"))?.status).toBe(401);
		expect(query).not.toHaveBeenCalled();
		expect(await (await read(""))?.json()).toMatchObject({
			tables: { ec_posts: 3, media: 3, users: 3 },
		});
		expect((await read("?table=users"))?.status).toBe(404);
		const page = await read("?table=ec_posts&offset=20&limit=500");
		expect(await page?.json()).toMatchObject({
			table: "ec_posts",
			rows: [{ id: "post-1", params: [50, 20] }],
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

	test("deletes primary storage without table-level foreign key failures", async () => {
		const deleteAll = vi.fn().mockResolvedValue(undefined);
		await EmDashDB.prototype.deleteTenantData.call({
			ctx: { storage: { deleteAll } },
		} as unknown as EmDashDB);
		expect(deleteAll).toHaveBeenCalledOnce();
	});

	test("routes replica deletion to the primary", async () => {
		const deleteAll = vi.fn();
		const deleteTenantData = vi.fn().mockResolvedValue(undefined);
		await EmDashDB.prototype.deleteTenantData.call({
			ctx: { storage: { deleteAll, primary: { deleteTenantData } } },
		} as unknown as EmDashDB);
		expect(deleteTenantData).toHaveBeenCalledOnce();
		expect(deleteAll).not.toHaveBeenCalled();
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
