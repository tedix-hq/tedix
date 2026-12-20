import { DatabaseSync } from "node:sqlite";
import { lt } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../../client";
import { configureLogStore } from "../../log-stores";
import { coreTable, postgresClientView } from "../../core-store/client";
import {
	appCatalogHealthHistory as schemaHealthHistory,
	appCatalogSyncLogs as schemaSyncLogs,
} from "../../schema/catalog-sync";
import {
	archivedCatalogHealthHistory,
	archivedCatalogSyncLogs,
} from "../../schema/logs-db";
import { createD1Facade } from "../../test/d1-facade";
import { tableDdl } from "../../test/schema-ddl";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	CatalogHistoryCopyError,
	copyCatalogHealthHistory,
	copyCompletedCatalogSyncLogs,
} from "./history-archive";
import { calculateCatalogAppUptime } from "./health-history";
import {
	ensureCatalogSnapshotSyncLog,
	getRecentAppCatalogSyncLogs,
} from "./sync-logs";

function store(tables: Parameters<typeof tableDdl>[0][]) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		tables.flatMap((t) => tableDdl(t, { foreignKeys: false })).join("\n"),
	);
	const binding = createD1Facade(sqlite);
	return { binding, db: createDbClient(binding) };
}

// Core history is on Postgres; the logs partitions stay D1 databases.
async function stores() {
	const { db: core, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO catalog.app_catalog (id, name, connector_type, last_synced_at) VALUES ('app', 'App', 'MCP', '2026-01-01')",
	);
	const writer = store([archivedCatalogSyncLogs, archivedCatalogHealthHistory]);
	const old = store([archivedCatalogSyncLogs, archivedCatalogHealthHistory]);
	configureLogStore(
		core,
		{ LOGS_DB: writer.binding, LOGS_DB_1: old.binding },
		[],
		postgresClientView(core),
	);
	return {
		core,
		writer: writer.db,
		old: old.db,
		appCatalogSyncLogs: coreTable(core, schemaSyncLogs),
		appCatalogHealthHistory: coreTable(core, schemaHealthHistory),
	};
}

const log = (id: string, startedAt: string, extra = {}) => ({
	id,
	syncType: "full",
	startedAt,
	completedAt: startedAt,
	status: "completed",
	details: { b: 1, a: 2 },
	...extra,
});

describe("catalog sync-log archive", () => {
	it("copies only finished rows below the cutoff, pages by cursor and dedupes reads", async () => {
		const { core, writer, appCatalogSyncLogs } = await stores();
		await core.insert(appCatalogSyncLogs).values([
			log("a", "2026-01-01T00:00:00.000Z"),
			log("b", "2026-01-01T00:00:00.000Z"),
			log("c", "2026-01-02T00:00:00.000Z", { status: "failed" }),
			log("running", "2026-01-03T00:00:00.000Z", {
				status: "running",
				completedAt: null,
			}),
			log("late", "2026-02-01T00:00:00.000Z"),
		]);
		const scope = { before: "2026-01-31T00:00:00.000Z" };
		const first = await copyCompletedCatalogSyncLogs(core, writer, scope);
		expect(first).toEqual({ verifiedRows: 3, next: null });
		expect(
			(await writer.select().from(archivedCatalogSyncLogs)).map((r) => r.id),
		).toEqual(["a", "b", "c"]);
		// Replay is idempotent and the source stays in core.
		expect(await copyCompletedCatalogSyncLogs(core, writer, scope)).toEqual(
			first,
		);
		expect(await core.select().from(appCatalogSyncLogs)).toHaveLength(5);
		// Overlap: core wins, order is newest first with id tie-break, limit applies after merge.
		const recent = await getRecentAppCatalogSyncLogs(core, 4);
		expect(recent.map((r) => r.id)).toEqual(["late", "running", "c", "b"]);
	});

	it("serves archived rows after the source is gone and guards snapshot replay", async () => {
		const { core, writer, appCatalogSyncLogs } = await stores();
		await core
			.insert(appCatalogSyncLogs)
			.values(log("snap", "2026-01-01T00:00:00.000Z"));
		await copyCompletedCatalogSyncLogs(core, writer, {
			before: "2026-02-01T00:00:00.000Z",
		});
		await core.delete(appCatalogSyncLogs);
		expect((await getRecentAppCatalogSyncLogs(core)).map((r) => r.id)).toEqual([
			"snap",
		]);
		const replay = await ensureCatalogSnapshotSyncLog(core, {
			id: "snap",
			syncType: "full",
			startedAt: "2026-03-01T00:00:00.000Z",
		});
		expect(replay.startedAt).toBe("2026-01-01T00:00:00.000Z");
		expect(await core.select().from(appCatalogSyncLogs)).toEqual([]);
	});

	it("skips ids a historical partition already holds and rejects a differing copy", async () => {
		const { core, writer, old, appCatalogSyncLogs } = await stores();
		await core
			.insert(appCatalogSyncLogs)
			.values(log("x", "2026-01-01T00:00:00.000Z"));
		await old
			.insert(archivedCatalogSyncLogs)
			.values(log("x", "2026-01-01T00:00:00.000Z"));
		await copyCompletedCatalogSyncLogs(core, writer, {
			before: "2026-02-01T00:00:00.000Z",
		});
		expect(await writer.select().from(archivedCatalogSyncLogs)).toEqual([]);
		await old.update(archivedCatalogSyncLogs).set({ error: "changed" });
		await expect(
			copyCompletedCatalogSyncLogs(core, writer, {
				before: "2026-02-01T00:00:00.000Z",
			}),
		).rejects.toBeInstanceOf(CatalogHistoryCopyError);
	});
});

describe("catalog health-history archive", () => {
	const check = (id: string, checkedAt: string, status = "healthy") => ({
		id,
		catalogAppId: "app",
		checkedAt,
		status: status as "healthy",
	});

	it("counts uptime once across core and partitions", async () => {
		const { core, writer, appCatalogHealthHistory } = await stores();
		const now = Date.now();
		const day = (n: number) => new Date(now - n * 86_400_000).toISOString();
		await core
			.insert(appCatalogHealthHistory)
			.values([
				check("h1", day(60), "unhealthy"),
				check("h2", day(50)),
				check("h3", day(10)),
				check("h4", day(1), "unhealthy"),
			]);
		const before = day(5);
		const first = await copyCatalogHealthHistory(core, writer, { before });
		expect(first.verifiedRows).toBe(3);
		// Overlapping copy: all-time uptime must equal the core-only answer.
		expect(await calculateCatalogAppUptime(core, "app", 0)).toBe(50);
		// Retire the old source rows: the archive now supplies them.
		await core
			.delete(appCatalogHealthHistory)
			.where(lt(appCatalogHealthHistory.checkedAt, day(30)));
		expect(await calculateCatalogAppUptime(core, "app", 0)).toBe(50);
		expect(await calculateCatalogAppUptime(core, "app", 30)).toBe(50);
		// The 55-day window drops h1 and keeps archived h2 with core's h3 and h4.
		expect(await calculateCatalogAppUptime(core, "app", 55)).toBeCloseTo(
			(2 / 3) * 100,
		);
		expect(await calculateCatalogAppUptime(core, "other", 0)).toBeNull();
	});

	it("pages with a cursor", async () => {
		const { core, writer, appCatalogHealthHistory } = await stores();
		for (let i = 0; i < 101; i += 5)
			await core
				.insert(appCatalogHealthHistory)
				.values(
					Array.from({ length: Math.min(5, 101 - i) }, (_, j) =>
						check(
							`h${String(i + j).padStart(3, "0")}`,
							"2026-01-01T00:00:00.000Z",
						),
					),
				);
		const scope = { before: "2026-02-01T00:00:00.000Z" };
		const page = await copyCatalogHealthHistory(core, writer, scope);
		expect(page.verifiedRows).toBe(100);
		expect(page.next).toEqual({
			checkedAt: "2026-01-01T00:00:00.000Z",
			id: "h099",
		});
		const rest = await copyCatalogHealthHistory(core, writer, {
			...scope,
			after: page.next!,
		});
		expect(rest).toEqual({ verifiedRows: 1, next: null });
	});
});
