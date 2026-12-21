import { afterEach, expect, test } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { createD1Facade } from "../test/d1-facade";
import { gzipSync } from "node:zlib";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	archiveSource,
	copyPages,
	keysetSource,
	loadCheckpoint,
	restoreDocsReleaseMarkers,
	saveCheckpoint,
	verifyCopy,
} from "../../../../scripts/db/core-copy";
import type {
	CopyTable,
	PgQuery,
} from "../../../../scripts/db/core-copy-types";

const table: CopyTable = {
	table: "copy_fixture",
	keys: ["id"],
	columns: {
		id: "value",
		organization_id: "value",
		payload: "json",
		active: "boolean",
		updated_at: "timestamp",
	},
};
const cleanup: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});
function sqliteFixture() {
	const sqlite = new DatabaseSync(":memory:");
	cleanup.push(() => sqlite.close());
	const d1 = createD1Facade(sqlite, { maxBoundParams: 100 });
	const read: Parameters<typeof keysetSource>[0]["read"] = async (
		sql,
		params,
	) =>
		(
			await d1
				.prepare(sql)
				.bind(...params)
				.all()
		).results as Record<string, unknown>[];
	return { sqlite, read };
}

const copyDefaults = { pauseMs: 0, save: async () => {} };

async function targetFixture() {
	const { engine, close } = await createMigratedPostgres();
	cleanup.push(close);
	const query: PgQuery = (sql, params) => engine.query(sql, params);
	return { engine, query };
}

async function copyTargetFixture() {
	const target = await targetFixture();
	await target.engine.exec(
		"CREATE TABLE copy_fixture (id TEXT PRIMARY KEY, organization_id TEXT, payload JSONB, active BOOLEAN, updated_at TIMESTAMPTZ)",
	);
	return target;
}

async function fixture() {
	const { sqlite, read } = sqliteFixture();
	sqlite.exec(
		"CREATE TABLE copy_fixture (id TEXT PRIMARY KEY, organization_id TEXT, payload TEXT, active INTEGER, updated_at TEXT); CREATE INDEX copy_updated ON copy_fixture(updated_at)",
	);
	const { engine, query } = await copyTargetFixture();
	const source = (extra: Partial<Parameters<typeof keysetSource>[0]> = {}) =>
		keysetSource({
			id: "immutable-fixture-v1",
			table: table.table,
			highWater: 8,
			read,
			...extra,
		});
	const insert = (id: string, time = "2026-01-01T00:00:00Z") =>
		sqlite
			.prepare("INSERT INTO copy_fixture VALUES (?, 'org_example', ?, 1, ?)")
			.run(id, '{"nested":{"a":1,"b":2}}', time);
	return { sqlite, engine, query, source, read, insert };
}

test("paced keyset copy replays the uncheckpointed page after checkpoint failure", async () => {
	const f = await fixture();
	const ids = ["row-1", "row-2", "row-3", "row-4", "row-5"];
	for (const id of ids) f.insert(id);
	const root = await mkdtemp(join(tmpdir(), "core-copy-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "checkpoint.json");
	let waitedForPage = false;
	let saved = 0;
	const options = {
		table,
		source: f.source({
			read: async (sql, params) => {
				expect(waitedForPage).toBe(true);
				waitedForPage = false;
				const plan = f.sqlite
					.prepare(`EXPLAIN QUERY PLAN ${sql}`)
					.all(...params);
				expect(
					plan.some((step) => String(step.detail).includes("SEARCH")),
				).toBe(true);
				return f.read(sql, params);
			},
		}),
		query: f.query,
		pageSize: 2,
		pauseMs: 25,
		wait: async (ms: number) => {
			expect(ms).toBe(25);
			waitedForPage = true;
		},
	};
	await expect(
		copyPages({
			...options,
			save: async (state) => {
				if (++saved === 2)
					throw new Error("power loss before checkpoint rename");
				await saveCheckpoint(path, state);
			},
		}),
	).rejects.toThrow("power loss");
	const checkpoint = await loadCheckpoint(path);
	expect(checkpoint.cursor).toEqual({ rowid: 2 });
	const copiedIds = async () =>
		(await f.engine.query("SELECT id FROM copy_fixture ORDER BY id")).rows;
	expect(await copiedIds()).toEqual(ids.slice(0, 4).map((id) => ({ id })));
	const state = await copyPages({
		...options,
		state: checkpoint,
		save: (state) => saveCheckpoint(path, state),
	});
	expect((await loadCheckpoint(path)).done).toBe(true);
	expect(await copiedIds()).toEqual(ids.map((id) => ({ id })));
	await verifyCopy(table, f.query, state);
	await f.engine.exec(
		"UPDATE copy_fixture SET payload = '{\"corrupted\":true}' WHERE id = 'row-3'",
	);
	await expect(verifyCopy(table, f.query, state)).rejects.toThrow(
		"verification checksum",
	);
});

test("delta includes timestamp ties and updates old rowids; hot copy excludes old history", async () => {
	const f = await fixture();
	f.insert("old", "2025-01-01T00:00:00Z");
	f.insert("first", "2026-01-01T00:00:00Z");
	f.insert("tie", "2026-01-01T00:00:00Z");
	f.insert("later", "2026-03-01T00:00:00Z");
	const base = {
		table,
		query: f.query,
		pageSize: 1,
		...copyDefaults,
	};
	await copyPages({
		...base,
		source: f.source({
			hot: { column: "updated_at", from: "2026-01-01T00:00:00Z" },
		}),
	});
	expect(
		(await f.engine.query("SELECT id FROM copy_fixture ORDER BY id")).rows,
	).toEqual([{ id: "first" }, { id: "later" }, { id: "tie" }]);
	f.sqlite.exec(
		"UPDATE copy_fixture SET updated_at = '2026-02-01T00:00:00Z', payload = '\"changed\"' WHERE id = 'old'",
	);
	const state = await copyPages({
		...base,
		source: f.source({
			delta: {
				column: "updated_at",
				after: "2026-01-01T00:00:00Z",
				through: "2026-02-01T00:00:00Z",
			},
		}),
	});
	expect(state.pages.flatMap((page) => page.keys.map((key) => key.id))).toEqual(
		["first", "tie", "old"],
	);
	expect(
		(await f.engine.query("SELECT payload FROM copy_fixture WHERE id = 'old'"))
			.rows,
	).toEqual([{ payload: "changed" }]);
});

test("rowid-only delta handles append-only tables and rejects a changed resume window", async () => {
	const f = await fixture();
	f.insert("one");
	const base = { ...copyDefaults, table, query: f.query };
	const source = f.source({ highWater: 1 });
	const state = await copyPages({ ...base, source });
	f.insert("two");
	f.insert("beyond-window");
	const delta = await copyPages({
		...base,
		source: f.source({ afterRowid: Number(state.cursor!.rowid), highWater: 2 }),
	});
	expect(delta.pages.flatMap((page) => page.keys)).toEqual([{ id: "two" }]);
	await expect(
		copyPages({ ...base, source: f.source({ highWater: 2 }), state }),
	).rejects.toThrow("different copy plan");
	await f.engine.exec("DELETE FROM copy_fixture WHERE id = 'one'");
	await expect(copyPages({ ...base, source, state })).rejects.toThrow(
		"verification checksum",
	);
});

const archiveOptions = {
	id: "archive-fixture",
	endpoint: `https://${"a".repeat(32)}.eu.r2.cloudflarestorage.com`,
	table: table.table,
	organization: "org_example",
};

test("EU archive resumes inside a compressed object and lists forward", async () => {
	const { engine, query } = await copyTargetFixture();
	const prefix = "d1-archive/v1/copy_fixture/org_example/";
	const keys = [
		prefix + "2025-01-01/1-3.ndjson.gz",
		prefix + "2025-01-02/4-4.ndjson.gz",
	];
	const row = (id: string) => ({
		id,
		organization_id: "org_example",
		payload: { text: "snow 雪" },
		active: true,
		updated_at: "2025-01-01T00:00:00Z",
		__rowid: 7,
	});
	const objects = new Map([
		[
			keys[0]!,
			gzipSync(
				[row("one"), row("two"), row("three")]
					.map((value) => JSON.stringify(value))
					.join("\n"),
			),
		],
		[keys[1]!, gzipSync(JSON.stringify(row("four")))],
	]);
	const options = {
		...archiveOptions,
		nextKey: async (_prefix: string, after: string) =>
			keys.find((key) => key > after) ?? null,
		get: async (key: string) => objects.get(key)!,
	};
	const base = {
		...copyDefaults,
		table,
		source: archiveSource(options),
		query,
		pageSize: 2,
	};
	const checkpoint = await copyPages({ ...base, maxPages: 1 });
	expect(checkpoint.cursor).toEqual({ key: keys[0], offset: 2 });
	await copyPages({ ...base, state: checkpoint });
	expect(
		(await engine.query("SELECT id, payload FROM copy_fixture ORDER BY id"))
			.rows,
	).toEqual(
		["four", "one", "three", "two"].map((id) => ({
			id,
			payload: { text: "snow 雪" },
		})),
	);
	expect(() =>
		archiveSource({ ...options, endpoint: "https://example.com" }),
	).toThrow("EU R2");
});

test("bad source pages and target coercion never advance the checkpoint", async () => {
	const f = await fixture();
	f.insert("one");
	await f.engine.exec(
		"CREATE FUNCTION alter_copy() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.payload = '{}'::jsonb; RETURN NEW; END $$; CREATE TRIGGER alter_copy BEFORE INSERT ON copy_fixture FOR EACH ROW EXECUTE FUNCTION alter_copy()",
	);
	let saves = 0;
	await expect(
		copyPages({
			table,
			source: f.source(),
			query: f.query,
			pauseMs: 0,
			save: async () => {
				saves++;
			},
		}),
	).rejects.toThrow("Copied page checksum");
	expect(saves).toBe(0);
	await expect(
		copyPages({
			table,
			source: {
				id: "stuck",
				page: async (cursor) => ({ rows: [{}], next: cursor }),
			},
			query: f.query,
			pauseMs: 0,
			save: async () => {
				saves++;
			},
		}),
	).rejects.toThrow("cursor did not advance");
	expect(saves).toBe(0);
});

test("a constraint failure rolls back the whole copied page", async () => {
	const f = await fixture();
	f.insert("valid");
	f.insert("forbidden");
	await f.engine.exec("ALTER TABLE copy_fixture ADD CHECK (id <> 'forbidden')");
	let saves = 0;
	await expect(
		copyPages({
			table,
			source: f.source(),
			query: f.query,
			pauseMs: 0,
			save: async () => {
				saves++;
			},
		}),
	).rejects.toThrow();
	expect(saves).toBe(0);
	expect((await f.engine.query("SELECT id FROM copy_fixture")).rows).toEqual(
		[],
	);
});

test("archive rejects corrupted retention objects and tenant mismatches", async () => {
	const prefix = "d1-archive/v1/copy_fixture/org_example/";
	const bytes = gzipSync(JSON.stringify({ organization_id: "org_other" }));
	const options = { ...archiveOptions, get: async () => bytes };
	const corrupt = archiveSource({
		...options,
		nextKey: async () => prefix + `2025-01-01/1-1-${"0".repeat(64)}.ndjson.gz`,
	});
	await expect(corrupt.page(null, 1)).rejects.toThrow(
		"object checksum mismatch",
	);
	const wrongTenant = archiveSource({
		...options,
		nextKey: async () => prefix + "2025-01-01/1-1.ndjson.gz",
	});
	await expect(wrongTenant.page(null, 1)).rejects.toThrow(
		"organization mismatch",
	);
});

test("wide core rows avoid the Postgres function argument limit and normalize epoch timestamps", async () => {
	const f = await fixture();
	const columns: CopyTable["columns"] = {
		...table.columns,
		updated_at: "epoch",
	};
	for (let i = 0; i < 60; i++) {
		const column = `extra_${i}`;
		columns[column] = "value";
		f.sqlite.exec(
			`ALTER TABLE copy_fixture ADD COLUMN ${column} TEXT DEFAULT 'example'`,
		);
	}
	await f.engine.exec(
		Array.from(
			{ length: 60 },
			(_, i) => `ALTER TABLE copy_fixture ADD COLUMN extra_${i} TEXT`,
		).join(";") +
			"; ALTER TABLE copy_fixture ADD COLUMN generated_value TEXT GENERATED ALWAYS AS (id || '-generated') STORED",
	);
	f.sqlite.exec(
		"INSERT INTO copy_fixture (id, organization_id, payload, active, updated_at) VALUES ('wide', 'org_example', '{\"key\":null}', 0, '1767225600')",
	);
	const wide = { ...table, columns };
	await copyPages({
		table: wide,
		source: f.source(),
		query: f.query,
		...copyDefaults,
	});
	expect(
		(
			await f.engine.query(
				"SELECT active, generated_value, updated_at FROM copy_fixture",
			)
		).rows,
	).toEqual([
		{
			active: false,
			generated_value: "wide-generated",
			updated_at: new Date("2026-01-01T00:00:00Z"),
		},
	]);
});

test("docs release copy preserves source rowid order, resumes ordinals and restores markers", async () => {
	const { sqlite, read } = sqliteFixture();
	sqlite.exec(`
		CREATE TABLE docs_sites (
			id TEXT PRIMARY KEY,
			slug TEXT NOT NULL,
			org_slug TEXT NOT NULL DEFAULT 'org',
			title TEXT NOT NULL DEFAULT 'Example',
			description TEXT NOT NULL DEFAULT 'Example',
			canonical_url TEXT NOT NULL DEFAULT 'https://example.test',
			source_provider TEXT NOT NULL DEFAULT 'git',
			active_build_id TEXT,
			latest_build_id TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE docs_releases (
			id TEXT PRIMARY KEY,
			site_id TEXT NOT NULL,
			build_id TEXT NOT NULL,
			previous_build_id TEXT,
			action TEXT NOT NULL,
			actor_type TEXT NOT NULL,
			actor_id TEXT NOT NULL,
			actor_session_id TEXT,
			created_at TEXT NOT NULL
		);
	`);
	const { engine, query } = await targetFixture();
	await engine.exec(
		"INSERT INTO organizations(id, name, slug) VALUES ('org', 'Example', 'org')",
	);
	const source = (tableName: string, highWater: number) =>
		keysetSource({
			id: `docs-${tableName}-v1`,
			table: tableName,
			highWater,
			read,
		});
	const time = "2026-01-01 00:00:00";
	const insertSite = sqlite.prepare(
		"INSERT INTO docs_sites (id, slug, active_build_id, latest_build_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
	);
	insertSite.run("site-a", "site-a", "build-a3", "build-a3", time, time);
	insertSite.run("site-b", "site-b", "build-b2", "build-b2", time, time);
	const insertRelease = sqlite.prepare(
		"INSERT INTO docs_releases (id, site_id, build_id, previous_build_id, action, actor_type, actor_id, actor_session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	for (const row of [
		["release-z", "site-a", "build-a1", null, "publish"],
		["release-a", "site-a", "build-a2", "build-a1", "publish"],
		["release-m", "site-b", "build-b1", "build-b0", "rollback"],
		["release-b", "site-a", "build-a3", "build-a2", "rollback"],
		["release-y", "site-b", "build-b2", "build-b1", "publish"],
	] as const)
		insertRelease.run(
			row[0],
			row[1],
			row[2],
			row[3],
			row[4],
			"service",
			"actor",
			null,
			time,
		);
	const siteTable: CopyTable = {
		table: "docs_sites",
		keys: ["id"],
		columns: {
			id: "value",
			slug: "value",
			org_slug: "value",
			title: "value",
			description: "value",
			canonical_url: "value",
			source_provider: "value",
			active_build_id: "value",
			latest_build_id: "value",
			created_at: "value",
			updated_at: "value",
		},
	};
	const releaseTable: CopyTable = {
		table: "docs_releases",
		keys: ["id"],
		columns: {
			id: "value",
			site_id: "value",
			build_id: "value",
			previous_build_id: "value",
			action: "value",
			actor_type: "value",
			actor_id: "value",
			actor_session_id: "value",
			created_at: "value",
			release_order: "value",
		},
		sourceRowid: "release_order",
	};
	await copyPages({
		table: siteTable,
		source: source("docs_sites", 2),
		query,
		...copyDefaults,
	});
	await engine.exec(
		`INSERT INTO docs_builds(id, site_id) VALUES ('build-a1','site-a'), ('build-a2','site-a'), ('build-a3','site-a'), ('build-a4','site-a'), ('build-b0','site-b'), ('build-b1','site-b'), ('build-b2','site-b')`,
	);
	const releaseOptions = {
		...copyDefaults,
		table: releaseTable,
		source: source("docs_releases", 5),
		query,
		pageSize: 2,
	};
	const checkpoint = await copyPages({ ...releaseOptions, maxPages: 1 });
	const state = await copyPages({ ...releaseOptions, state: checkpoint });
	expect(
		(
			await engine.query(
				"SELECT id, release_order::integer AS release_order FROM docs_releases ORDER BY release_order",
			)
		).rows,
	).toEqual([
		{ id: "release-z", release_order: 1 },
		{ id: "release-a", release_order: 2 },
		{ id: "release-m", release_order: 3 },
		{ id: "release-b", release_order: 4 },
		{ id: "release-y", release_order: 5 },
	]);
	await restoreDocsReleaseMarkers(query, ["site-a", "site-b"]);
	expect(
		(
			await engine.query(
				"SELECT id, active_build_id, active_release_id FROM docs_sites ORDER BY id",
			)
		).rows,
	).toEqual([
		{
			id: "site-a",
			active_build_id: "build-a3",
			active_release_id: "release-b",
		},
		{
			id: "site-b",
			active_build_id: "build-b2",
			active_release_id: "release-y",
		},
	]);
	await engine.query(
		`INSERT INTO docs_releases (
			id, site_id, build_id, previous_build_id, action, actor_type, actor_id,
			actor_session_id, created_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
		[
			"release-native",
			"site-a",
			"build-a4",
			"build-a3",
			"publish",
			"service",
			"actor",
			null,
			time,
		],
	);
	expect(
		(
			await engine.query(
				"SELECT release_order::integer AS release_order FROM docs_releases WHERE id = 'release-native'",
			)
		).rows,
	).toEqual([{ release_order: 6 }]);
	await verifyCopy(releaseTable, query, state);
	await restoreDocsReleaseMarkers(query, ["site-a", "site-b"]);
	expect(
		(
			await engine.query(
				"SELECT id, active_release_id FROM docs_sites ORDER BY id",
			)
		).rows,
	).toEqual([
		{ id: "site-a", active_release_id: "release-native" },
		{ id: "site-b", active_release_id: "release-y" },
	]);
});
