import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, createDbSession } from "../client";
import { configureLogStore, getLogStores } from "../log-stores";
import { logPartition } from "../schema/logs-db";
import { withD1Ledger } from "../d1-ledger";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	mergeLogStoreRows,
	overlappingLogPartitions,
	readLogStores,
	readLogStoresAndArchives,
} from "./log-store";
import type { DbQueryClient } from "../query-client";
import type { LogArchiveSource } from "./log-archive";

function store(partition?: { from: string; to?: string }) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(logPartition));
	if (partition)
		sqlite
			.prepare("INSERT INTO log_partition VALUES (?, ?, ?, ?, ?)")
			.run(
				"partition-example",
				partition.to ? "sealed" : "active",
				partition.from,
				partition.to ?? null,
				"2026-01-01T00:00:00.000Z",
			);
	const binding = createD1Facade(sqlite);
	return { sqlite, binding, db: createDbClient(binding) };
}

afterEach(() => vi.useRealTimers());

describe("log partition directory", () => {
	it("keeps main-only fallback and rejects a logs database without a directory row", async () => {
		const main = store();
		const logs = store();
		const read = vi.fn(async () => []);
		expect(await readLogStores(main.db, read)).toBeNull();
		expect(read).not.toHaveBeenCalled();
		configureLogStore(main.db, { LOGS_DB: logs.binding });
		await expect(
			readLogStores(main.db, read, { to: "2000-01-01" }),
		).rejects.toThrow("Logs partition has no log_partition row");
		expect(read).not.toHaveBeenCalled();
	});

	it("discovers numbered partitions, reads all without a range and dedupes main first", async () => {
		const main = store();
		const active = store({ from: "2026-03-01" });
		const old = store({ from: "2026-01-01", to: "2026-01-31" });
		const middle = store({ from: "2026-02-01", to: "2026-02-28" });
		const directories = [active, old, middle].map((s) =>
			vi.spyOn(s.binding, "prepare"),
		);
		configureLogStore(main.db, {
			LOGS_DB_12: middle.binding,
			LOGS_DB_2: old.binding,
			LOGS_DB: active.binding,
			LOGS_DB_COPY: store().binding,
		});
		const stores = getLogStores(main.db)!;
		expect(stores.partitions.map((p) => p.binding)).toEqual([
			"LOGS_DB",
			"LOGS_DB_2",
			"LOGS_DB_12",
		]);
		expect(stores.logs?.$client).toBe(createDbClient(active.binding).$client);
		const pages = await readLogStores(main.db, async (db) => [
			{
				id: "duplicate",
				source: db.$client === main.db.$client ? "main" : "logs",
			},
			{
				id: stores.partitions.find((p) => p.db === db)?.binding ?? "main",
				source: "unique",
			},
		]);
		expect(pages).toHaveLength(4);
		for (const directory of directories)
			expect(directory).not.toHaveBeenCalled();
		const rows = mergeLogStoreRows(pages!);
		expect(rows).toHaveLength(5);
		expect(rows[0]).toEqual({ id: "duplicate", source: "main" });
		expect(mergeLogStoreRows(pages!, { offset: 2, limit: 1 })).toEqual([
			{ id: "LOGS_DB", source: "unique" },
		]);
	});

	it("can invoke logs stores before main without changing the default", async () => {
		const main = store();
		const logs = store();
		configureLogStore(main.db, { LOGS_DB: logs.binding });
		const source = (db: DbQueryClient) =>
			Promise.resolve(db.$client === main.db.$client ? "main" : "logs");
		expect(await readLogStores(main.db, source)).toEqual(["main", "logs"]);
		expect(
			await readLogStores(main.db, source, { order: "logs-first" }),
		).toEqual(["logs", "main"]);
	});

	it("skips non-overlapping partitions and includes boundary timestamps", async () => {
		const main = store();
		const active = store({ from: "2026-03-01" });
		const old = store({ from: "2026-01-01", to: "2026-02-01" });
		configureLogStore(main.db, {
			LOGS_DB: active.binding,
			LOGS_DB_7: old.binding,
		});
		const read = vi.fn(async (db) => db.$client);
		expect(
			await readLogStores(main.db, read, {
				from: "2026-02-01",
				to: "2026-02-01",
			}),
		).toEqual([main.db.$client, old.db.$client]);
		expect(read).toHaveBeenCalledTimes(2);
		expect(await readLogStores(main.db, read, { from: "2026-04-01" })).toEqual([
			main.db.$client,
			active.db.$client,
		]);
	});

	it("shares completed directory reads across invocations and refreshes after 30 seconds", async () => {
		vi.useFakeTimers();
		const main = store();
		const logs = store({ from: "2026-01-01" });
		const directPrepare = vi.spyOn(logs.binding, "prepare");
		// Both binding paths reach SQLite; exclude the observer's sampled SELECT 1.
		const sqlitePrepare = vi.spyOn(logs.sqlite, "prepare");
		const isDirectoryRead = ([sql]: readonly [string, ...unknown[]]) =>
			sql.includes('from "log_partition"');
		const directoryReads = () =>
			sqlitePrepare.mock.calls.filter(isDirectoryRead);
		const otherRequest = createDbClient(main.binding);
		configureLogStore(main.db, { LOGS_DB_1: logs.binding });
		configureLogStore(otherRequest, { LOGS_DB_1: logs.binding });
		const read = (db: typeof main.db) =>
			readLogStores(db, async () => [], { from: "2026-01-01" });
		await withD1Ledger("first", async () => {
			const pending = Promise.all([read(main.db), read(otherRequest)]);
			vi.setSystemTime(Date.now() + 7_629);
			await pending;
		});
		const session = createDbSession(logs.binding);
		configureLogStore(otherRequest, { LOGS_DB_1: session.db.$client });
		await vi.advanceTimersByTimeAsync(29_999);
		await withD1Ledger("second", () => read(otherRequest));
		expect(directoryReads()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await Promise.all([
			withD1Ledger("third", () => read(main.db)),
			withD1Ledger("fourth", () => read(otherRequest)),
		]);
		// Pending reads belong to their own invocation: one per binding path.
		expect(directPrepare.mock.calls.filter(isDirectoryRead)).toHaveLength(2);
		expect(directoryReads()).toHaveLength(3);
	});

	it("keeps sealed ranges and lets index-guarded reads search the writer", async () => {
		vi.useFakeTimers();
		const main = store();
		const writer = store({ from: "2026-03-01" });
		const sealed = store({ from: "2026-01-01", to: "2026-02-01" });
		const reads = [writer, sealed].map((s) => vi.spyOn(s.binding, "prepare"));
		configureLogStore(main.db, {
			LOGS_DB: writer.binding,
			LOGS_DB_1: sealed.binding,
		});
		const bindings = getLogStores(main.db)!.partitions;
		const options = {
			from: "2026-01-15",
			to: "2026-01-20",
			searchWriter: true,
		};
		expect(
			(await overlappingLogPartitions(bindings, options)).map(
				(db) => db.$client,
			),
		).toEqual([writer.db.$client, sealed.db.$client]);
		await vi.advanceTimersByTimeAsync(3_600_000);
		await overlappingLogPartitions(bindings, options);
		expect(reads.map((read) => read.mock.calls.length)).toEqual([0, 1]);
	});

	it("surfaces partition query failures instead of returning a partial timeline", async () => {
		const main = store();
		const logs = store();
		configureLogStore(main.db, { LOGS_DB_1: logs.binding });
		await expect(
			readLogStores(main.db, async (db) => {
				if (db.$client === logs.db.$client)
					throw new Error("partition unavailable");
				return [{ id: "main" }];
			}),
		).rejects.toThrow("partition unavailable");
	});

	it("surfaces directory failures and retries them without caching the failure", async () => {
		const main = store();
		const logs = store();
		logs.sqlite.exec("DROP TABLE log_partition");
		configureLogStore(main.db, { LOGS_DB_1: logs.binding });
		await expect(
			readLogStores(main.db, async () => [], { from: "2026-01-01" }),
		).rejects.toThrow();
		logs.sqlite.exec(schemaDdl(logPartition));
		logs.sqlite.exec(
			"INSERT INTO log_partition VALUES ('open', 'active', '1970-01-01T00:00:00.000Z', NULL, '2026-01-01T00:00:00.000Z')",
		);
		expect(
			await readLogStores(main.db, async () => [], { from: "2026-01-01" }),
		).toEqual([[], []]);
	});

	it("rejects ambiguous directories and invalid sealed bounds", async () => {
		const main = store();
		const logs = store({ from: "2026-01-01", to: "2026-02-01" });
		logs.sqlite.exec(
			"INSERT INTO log_partition VALUES ('second', 'active', '2026-02-01', NULL, '2026-02-01')",
		);
		configureLogStore(main.db, { LOGS_DB_1: logs.binding });
		await expect(
			readLogStores(main.db, async () => [], { from: "2026-01-01" }),
		).rejects.toThrow("Multiple log_partition rows");
		logs.sqlite.exec(
			"DELETE FROM log_partition WHERE id = 'second'; UPDATE log_partition SET to_ts = NULL",
		);
		await expect(
			readLogStores(main.db, async () => [], { from: "2026-01-01" }),
		).rejects.toThrow("Invalid log_partition");
	});

	it("supports historical-only bindings without redirecting writers and ignores duplicate bindings", async () => {
		const main = store();
		const logs = store();
		configureLogStore(main.db, {
			LOGS_DB_4: logs.binding,
			LOGS_DB_8: logs.binding,
		});
		expect(getLogStores(main.db)?.logs).toBeUndefined();
		expect(await readLogStores(main.db, async () => [])).toEqual([[], []]);
	});

	it("merges verified archive pages after database stores with main-first dedupe", async () => {
		const main = store();
		const logs = store();
		const archive: LogArchiveSource = {
			listPartitions: async () => [],
			readPage: (async () => ({
				rows: [
					{ id: "duplicate", source: "archive" },
					{ id: "archive-only", source: "archive" },
				],
				hasMore: false,
			})) as LogArchiveSource["readPage"],
			receipt: async () => null,
		};
		configureLogStore(main.db, { LOGS_DB: logs.binding }, [archive]);
		const pages = await readLogStoresAndArchives(
			main.db,
			async (db) => [
				{
					id: "duplicate",
					source: db.$client === main.db.$client ? "main" : "logs",
				},
			],
			{
				readArchive: (source) =>
					source
						.readPage<{ id: string; source: string }>({
							table: "t",
							ownerId: "o",
							limit: 10,
							order: "asc",
						})
						.then((page) => page.rows),
			},
		);
		expect(pages).toHaveLength(3);
		expect(mergeLogStoreRows(pages!)).toEqual([
			{ id: "duplicate", source: "main" },
			{ id: "archive-only", source: "archive" },
		]);
	});
});
