import { afterEach, expect, it, vi } from "vite-plus/test";
import type { DbClient } from "../client";
import { createCoreStore } from "./client";
import { withCachedCoreRead } from "./cached";
import { coreDb, withCoreStore } from "./scope";

vi.mock("./client", async (original) => ({
	...(await original<typeof import("./client")>()),
	createCoreStore: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

it("routes display reads to the cached binding without changing the primary scope", async () => {
	const primary = {} as DbClient;
	const cached = {} as DbClient;
	const closePrimary = vi.fn().mockResolvedValue(undefined);
	const closeCached = vi.fn().mockResolvedValue(undefined);
	const log = vi.spyOn(console, "info").mockImplementation(() => {});
	const env = {
		CORE_STORE: "postgres",
		CORE_HYPERDRIVE: { connectionString: "postgres://primary.invalid/db" },
		CORE_HYPERDRIVE_CACHED: {
			connectionString: "postgres://replica.invalid/db",
		},
	};
	vi.mocked(createCoreStore)
		.mockResolvedValueOnce({ db: primary, close: closePrimary })
		.mockResolvedValueOnce({
			db: cached,
			close: closeCached,
			stats: { queries: 2 },
		});
	await withCoreStore(env, async () => {
		const value = await withCachedCoreRead(
			env,
			primary,
			"apps.list",
			async (db) => {
				expect(db).toBe(cached);
				expect(coreDb(env)).toBe(primary);
				return ["display result"];
			},
		);
		expect(value).toEqual(["display result"]);
		expect(closeCached).toHaveBeenCalledOnce();
		expect(closePrimary).not.toHaveBeenCalled();
		expect(coreDb(env)).toBe(primary);
	});
	expect(createCoreStore).toHaveBeenLastCalledWith({
		CORE_STORE: "postgres",
		CORE_HYPERDRIVE: env.CORE_HYPERDRIVE_CACHED,
	});
	expect(log).toHaveBeenCalledWith({
		event: "core_store_cached_read",
		label: "apps.list",
		queries: 2,
		wallMs: expect.any(Number),
	});
	expect(closePrimary).toHaveBeenCalledOnce();
});

it("closes a failed cached read without retrying on the primary", async () => {
	const close = vi.fn().mockResolvedValue(undefined);
	vi.spyOn(console, "info").mockImplementation(() => {});
	vi.mocked(createCoreStore).mockResolvedValue({ db: {} as DbClient, close });
	const read = vi.fn().mockRejectedValue(new Error("replica unavailable"));
	await expect(
		withCachedCoreRead(
			{
				CORE_STORE: "postgres",
				CORE_HYPERDRIVE_CACHED: {
					connectionString: "postgres://replica.invalid/db",
				},
			},
			{} as DbClient,
			"apps.list",
			read,
		),
	).rejects.toThrow("replica unavailable");
	expect(read).toHaveBeenCalledOnce();
	expect(close).toHaveBeenCalledOnce();
});

it("uses the supplied client on D1 and installations without a cached binding", async () => {
	const primary = {} as DbClient;
	for (const env of [{}, { CORE_STORE: "d1" }, { CORE_STORE: "postgres" }]) {
		const read = vi.fn().mockResolvedValue("result");
		expect(await withCachedCoreRead(env, primary, "apps.list", read)).toBe(
			"result",
		);
		expect(read).toHaveBeenCalledWith(primary);
	}
});

it("reads from the configured replica URL without Hyperdrive, else from the primary", async () => {
	const primary = {} as DbClient;
	const replica = {} as DbClient;
	vi.spyOn(console, "info").mockImplementation(() => {});
	vi.mocked(createCoreStore).mockResolvedValueOnce({
		db: replica,
		close: vi.fn().mockResolvedValue(undefined),
	});
	const base = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: "postgres://primary.invalid/db",
	};
	await withCachedCoreRead(
		{ ...base, CORE_DATABASE_CACHED_URL: "postgres://replica.invalid/db" },
		primary,
		"apps.list",
		async (db) => expect(db).toBe(replica),
	);
	expect(createCoreStore).toHaveBeenLastCalledWith({
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: "postgres://replica.invalid/db",
	});
	await withCachedCoreRead(base, primary, "apps.list", async (db) =>
		expect(db).toBe(primary),
	);
	expect(createCoreStore).toHaveBeenCalledTimes(1);
});
