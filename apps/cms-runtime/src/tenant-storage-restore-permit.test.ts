import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test, vi } from "vite-plus/test";

import type { EmDashDB, EmDashDBStub } from "./emdash-db";
import { publishedFallback } from "./published-fallback";
import { cachedTenantPage, pageCacheEntry } from "./tenant-page-cache";
import {
	NATIVE_PAGE_HEADER,
	PAGE_REVISION_HEADER,
	type PageCacheRevisions,
} from "./native-page-cache";
// Load the Worker exports before the test pool resolves DB_DO.
import "./index";

// Permit admission, fence closure and the page-cache revision are shared-core
// queries, covered on migrated Postgres in
// test/tenant-storage-restore-permit.core-store.test.ts. Here they are stubbed
// so these cases exercise the DB_DO tenant SQLite and published-page object.
const revisions = vi.hoisted(() => new Map<string, PageCacheRevisions>());
vi.mock("./tenant-restore-fence", async (original) => ({
	...(await original<typeof import("./tenant-restore-fence")>()),
	withCmsRestorePermit: async (
		_db: unknown,
		_identity: unknown,
		run: () => Promise<unknown>,
	) => ({ admitted: true, value: await run() }),
}));
vi.mock("@tedix/db/queries/cms-restore-fences/permits", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/cms-restore-fences/permits")
	>()),
	checkCmsRestoreWriteAdmission: async () => true,
}));
vi.mock("@tedix/db/queries/cms-restore-fences/fences", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/cms-restore-fences/fences")
	>()),
	closeCmsRestoreFence: async () => true,
}));
vi.mock("@tedix/db/queries/cms-sites/cache-revision", () => ({
	rotateCmsSitePageCacheRevision: async (
		_db: unknown,
		input: { siteId: string; revision: string; entryBucket?: number },
	) => {
		const config = { ...revisions.get(input.siteId) };
		config.pageCacheRevision = input.revision;
		if (input.entryBucket === undefined)
			config.pageCacheSharedRevision = input.revision;
		else
			config.pageCacheEntryRevisions = {
				...config.pageCacheEntryRevisions,
				[String(input.entryBucket)]: input.revision,
			};
		revisions.set(input.siteId, config);
	},
}));

// The first call into DB_DO loads the EmDash module graph.
beforeAll(async () => {
	await coordinatorFor("warm-up").query("SELECT 1");
}, 120_000);

async function site() {
	const id = crypto.randomUUID();
	const identity = { siteId: id, slug: `tenant-${id}`, restoreEpoch: 0 };
	await coordinatorFor(identity.slug).query(
		"CREATE TABLE content (id INTEGER PRIMARY KEY, title TEXT)",
	);
	return identity;
}

function coordinatorFor(slug: string) {
	const namespace = (
		env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
	).DB_DO;
	return namespace.get(namespace.idFromName(slug));
}

describe("published pages across a restore fence", () => {
	test.each(["restore", "unpublish"])(
		"%s retires saved pages and rejects a delayed save from the old generation",
		async (operation) => {
			const identity = await site();
			const fallback = publishedFallback(env as never, identity.slug);
			const ticket = await fallback.publishedFallback(identity.slug, {
				action: "ticket",
			});
			const save = {
				action: "save" as const,
				key: "/",
				generation: ticket.generation!,
				page: {
					body: new TextEncoder().encode("published").buffer,
					headers: [["content-type", "text/html"]] as [string, string][],
				},
			};
			await fallback.publishedFallback(identity.slug, save);
			expect(
				(
					await fallback.publishedFallback(identity.slug, {
						action: "read",
						key: "/",
					})
				).page,
			).toBeDefined();
			const coordinator = coordinatorFor(identity.slug);
			if (operation === "restore") {
				const fence = {
					...identity,
					generation: "fallback-test",
					captureId: "capture",
				};
				expect(await coordinator.closeCmsSiteRestoreFence(fence)).toBe(true);
				await fallback.publishedFallback(identity.slug, save);
				expect(
					(
						await fallback.publishedFallback(identity.slug, {
							action: "read",
							key: "/",
						})
					).page,
				).toBeUndefined();
				await fallback.publishedFallback(identity.slug, {
					action: "unblock",
					token: "restore:fallback-test",
				});
			} else {
				await coordinator.queryWithRestorePermit(
					identity,
					"DELETE FROM content",
				);
			}
			await fallback.publishedFallback(identity.slug, save);
			expect(
				(
					await fallback.publishedFallback(identity.slug, {
						action: "read",
						key: "/",
					})
				).page,
			).toBeUndefined();
			const fresh = await fallback.publishedFallback(identity.slug, {
				action: "ticket",
			});
			await fallback.publishedFallback(identity.slug, {
				...save,
				generation: fresh.generation!,
			});
			expect(
				(
					await fallback.publishedFallback(identity.slug, {
						action: "read",
						key: "/",
					})
				).page,
			).toBeDefined();
		},
	);
});

test("native body publication preserves a sibling cache entry and shared changes invalidate it", async () => {
	const identity = await site();
	const stub = coordinatorFor(identity.slug) as unknown as EmDashDBStub;
	await stub.query(
		"CREATE TABLE ec_pages (id TEXT PRIMARY KEY, status TEXT, content TEXT, title TEXT, version INTEGER, updated_at TEXT)",
	);
	await stub.query(
		"INSERT INTO ec_pages VALUES ('entry-a', 'published', 'before', 'A', 1, 'before'), ('entry-b', 'published', 'before', 'B', 1, 'before')",
	);
	const config = async (): Promise<PageCacheRevisions> => ({
		...revisions.get(identity.siteId),
	});
	const bodies = new Map<string, string>();
	const serve = async (id: string, declared = true) => {
		const tasks: Promise<unknown>[] = [];
		const response = await cachedTenantPage({
			cache: (caches as unknown as { default: Cache }).default,
			key: new Request(
				`https://cache.example/${identity.slug}/${id}/${declared}`,
			),
			templateSlug: "tedix",
			pathname: "/page",
			revisions: await config(),
			waitUntil: (task) => tasks.push(task),
			render: async () => {
				const result = await stub.queryWithRestorePermit(
					identity,
					"SELECT * FROM ec_pages WHERE id = ?",
					[id],
				);
				const response = new Response(String(result.rows[0]?.content), {
					headers: { "Content-Type": "text/html", [NATIVE_PAGE_HEADER]: id },
				});
				if (!declared) response.headers.delete(NATIVE_PAGE_HEADER);
				return response;
			},
		});
		bodies.set(id, await response.text());
		await Promise.all(tasks);
		expect(response.headers.has(NATIVE_PAGE_HEADER)).toBe(false);
		expect(response.headers.has(PAGE_REVISION_HEADER)).toBe(false);
		return response.headers.get("X-Tedix-Page-Cache");
	};
	await (caches as unknown as { default: Cache }).default.put(
		new Request(`https://cache.example/${identity.slug}/entry-a/true`),
		pageCacheEntry(
			new Response("legacy", { headers: { "Content-Type": "text/html" } }),
			{ freshSeconds: 1800, staleSeconds: 0 },
			Date.now(),
		),
	);
	expect(await serve("entry-a")).toBe("MISS");
	expect(await serve("entry-b")).toBe("MISS");
	expect(await serve("entry-b", false)).toBe("MISS");
	await stub.query(
		"CREATE TABLE revisions (id TEXT PRIMARY KEY, collection TEXT, entry_id TEXT, data TEXT)",
	);
	await stub.queryWithRestorePermit(
		identity,
		'insert into "revisions" ("id", "collection", "entry_id", "data") values (?, ?, ?, ?)',
		["rev-a", "pages", "entry-a", "{}"],
	);
	expect(await serve("entry-b")).toBe("HIT");
	expect(await serve("entry-a")).toBe("MISS");
	await stub.queryWithRestorePermit(
		identity,
		'UPDATE "ec_pages" SET "content" = ?, "version" = version + 1 WHERE "id" = ?',
		["after", "entry-a"],
	);
	expect(await serve("entry-b")).toBe("HIT");
	expect(await serve("entry-a")).toBe("MISS");
	expect(await serve("entry-b", false)).toBe("MISS");
	expect(bodies.get("entry-a")).toBe("after");
	await stub.queryWithRestorePermit(
		identity,
		'UPDATE "ec_pages" SET "title" = ? WHERE "id" = ?',
		["New title", "entry-a"],
	);
	expect(await serve("entry-b")).toBe("MISS");
	await stub.query(
		"CREATE TRIGGER update_sibling AFTER UPDATE ON ec_pages BEGIN UPDATE ec_pages SET content = 'triggered' WHERE id = 'entry-b'; END",
	);
	await stub.queryWithRestorePermit(
		identity,
		"UPDATE ec_pages SET content = ? WHERE id = ?",
		["trigger", "entry-a"],
	);
	expect(await serve("entry-b")).toBe("MISS");
	expect(bodies.get("entry-b")).toBe("triggered");
});

test("page-cache revisions distinguish content writes from reads and maintenance", async () => {
	const identity = await site();
	const stub = coordinatorFor(identity.slug);
	const revision = async () =>
		revisions.get(identity.siteId)?.pageCacheRevision;
	const before = await revision();
	await stub.queryWithRestorePermit(identity, "SELECT * FROM content");
	expect(await revision()).toBe(before);
	await stub.queryWithRestorePermit(
		identity,
		'UPDATE "content" SET title = ? WHERE id = -1',
		["Nothing"],
	);
	expect(await revision()).toBe(before);
	await stub.query(
		"CREATE TABLE _emdash_404_log (id INTEGER PRIMARY KEY, hits INTEGER)",
	);
	await stub.query("INSERT INTO _emdash_404_log VALUES (1, 1)");
	await stub.query(
		"CREATE TABLE options (name TEXT PRIMARY KEY, value TEXT, revision TEXT)",
	);
	const optionUpsert =
		'insert into "options" ("name", "value", "revision") values (?, ?, ?) on conflict ("name") do update set "value" = ?, "revision" = ?';
	await stub.query(
		"CREATE TABLE _emdash_cron_tasks (id INTEGER PRIMARY KEY, status TEXT, locked_at TEXT)",
	);
	await stub.query(
		"INSERT INTO _emdash_cron_tasks (id, status, locked_at) VALUES (1, 'running', 'before')",
	);
	await stub.batchQueryWithRestorePermit(identity, [
		{ sql: "UPDATE _emdash_404_log SET hits = hits + 1 WHERE id = 1" },
		{
			sql: "UPDATE _emdash_cron_tasks SET status = 'idle', locked_at = NULL WHERE id = 1",
		},
	]);
	expect(await revision()).toBe(before);
	await stub.queryWithRestorePermit(identity, optionUpsert, [
		"system:scheduler:last_completed_at",
		'"now"',
		"r1",
		'"now"',
		"r1",
	]);
	expect(await revision()).toBe(before);
	await stub.query(
		"CREATE TABLE _emdash_media_usage_work (id INTEGER PRIMARY KEY, state TEXT)",
	);
	await stub.query(
		"INSERT INTO _emdash_media_usage_work VALUES (1, 'pending')",
	);
	await stub.queryWithRestorePermit(
		identity,
		"WITH due AS (SELECT id FROM _emdash_media_usage_work WHERE state = 'pending') UPDATE _emdash_media_usage_work SET state = 'leased' WHERE id IN (SELECT id FROM due)",
	);
	expect(await revision()).toBe(before);
	await stub.query(
		"CREATE TABLE _plugin_storage (plugin_id TEXT, collection TEXT, data TEXT)",
	);
	const indexSql =
		"CREATE INDEX IF NOT EXISTS idx_plugin_example ON _plugin_storage(plugin_id)";
	await stub.queryWithRestorePermit(identity, indexSql);
	expect(await revision()).toBe(before);
	await stub.queryWithRestorePermit(
		identity,
		"DROP INDEX IF EXISTS idx_plugin_example",
	);
	expect(await revision()).toBe(before);
	await stub.queryWithRestorePermit(identity, optionUpsert, [
		"site:title",
		'"New title"',
		"r2",
		'"New title"',
		"r2",
	]);
	const afterSettings = await revision();
	expect(afterSettings).not.toBe(before);
	// Nothing read the site since that rotation, so no cached page can be
	// older than these writes: one rotation covers the whole burst.
	await stub.queryWithRestorePermit(
		identity,
		"INSERT INTO content (title) VALUES (?)",
		["Published"],
	);
	expect(await revision()).toBe(afterSettings);
	await stub.queryWithRestorePermit(identity, "SELECT * FROM content");
	await stub.queryWithRestorePermit(
		identity,
		"INSERT INTO content (title) VALUES (?)",
		["Published"],
	);
	const published = await revision();
	expect(published).not.toBe(afterSettings);
	await stub.query("CREATE VIEW editable_content AS SELECT * FROM content");
	await stub.query(
		"CREATE TRIGGER edit_content INSTEAD OF UPDATE ON editable_content BEGIN UPDATE content SET title = NEW.title WHERE id = OLD.id; END",
	);
	await stub.queryWithRestorePermit(identity, "SELECT * FROM content");
	expect(
		await stub.queryWithRestorePermit(
			identity,
			"UPDATE editable_content SET title = 'Via trigger'",
		),
	).toMatchObject({ changes: 0 });
	const triggered = await revision();
	expect(triggered).not.toBe(published);
	await stub.queryWithRestorePermit(identity, "SELECT * FROM content");
	await stub.queryWithRestorePermit(
		identity,
		"WITH errors AS (SELECT * FROM _emdash_404_log) UPDATE content SET title = ? WHERE EXISTS (SELECT 1 FROM errors)",
		["Published with error context"],
	);
	const contextualWrite = await revision();
	expect(contextualWrite).not.toBe(triggered);
	await stub.batchQueryWithRestorePermit(identity, [
		{ sql: "SELECT * FROM content" },
		{ sql: "UPDATE _emdash_404_log SET hits = hits + 1 WHERE id = 1" },
		{ sql: indexSql },
		{ sql: "INSERT INTO _plugin_storage VALUES ('example', 'items', '{}')" },
	]);
	expect(await revision()).not.toBe(contextualWrite);
});
