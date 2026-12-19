import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { withD1Ledger } from "./d1-ledger";
import { observeD1 } from "./slow-query";
import { withTransientD1ReadRetry } from "./utils/d1-retry";
import { logQueryFailure } from "./utils/query-failure";

function fixture(duration = 1_001) {
	let clock = 0;
	vi.spyOn(performance, "now").mockImplementation(() => clock);
	// Keep raw() instance probes off unless a test samples them.
	vi.spyOn(Math, "random").mockReturnValue(0.99);
	const log = vi.spyOn(console, "warn").mockImplementation(() => {});
	const result = {
		results: [{ value: 7 }],
		success: true,
		meta: { rows_read: 500, duration },
	};
	const execute = vi.fn(async () => {
		clock += duration;
		return result;
	});
	const native = {
		bind: vi.fn(() => native),
		all: execute,
		run: execute,
		raw: execute,
		first: execute,
	};
	const database = {
		prepare: vi.fn(() => native),
		batch: vi.fn(async (batch: unknown[]) => {
			expect(batch).toEqual([native]);
			clock += duration;
			return [result];
		}),
	};
	return {
		db: observeD1(database as unknown as D1Database),
		database,
		native,
		result,
		log,
	};
}

afterEach(() => vi.restoreAllMocks());

describe("slow D1 observation", () => {
	it("logs a D1 cause once when the retry boundary sees its Drizzle wrapper", async () => {
		const { db, native } = fixture();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = new Error("D1_ERROR: no such column: missing: SQLITE_ERROR");
		native.all.mockRejectedValueOnce(error);
		await expect(
			withTransientD1ReadRetry(
				"identity",
				async () => {
					try {
						return await db
							.prepare("SELECT missing WHERE id = 'private'")
							.all();
					} catch (cause) {
						throw new Error("Failed query: ...\nparams: private", { cause });
					}
				},
				{ timeoutMs: 1000 },
			),
		).rejects.toHaveProperty("cause", error);
		expect(log).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				dbMessage: "no such column: missing",
				dbCode: "SQLITE_ERROR",
				query: "SELECT missing WHERE id =",
			}),
		);
	});

	it("keeps quoted identifiers in a Postgres failure and logs its SQLSTATE", () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = Object.assign(
			new Error('relation "work_items" does not exist'),
			{ code: "42P01" },
		);
		logQueryFailure(error, "postgres.query", {
			text: `select "id", "work_items"."title" from "work_items" where "id" = 'private-id' and "n" = 42`,
		});
		expect(log).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				query:
					'select "id", "work_items"."title" from "work_items" where "id" =',
				sqlState: "42P01",
				dbCode: "42P01",
			}),
		);
		expect(JSON.stringify(log.mock.calls)).not.toContain("private-id");
	});

	it("names a postgres.js connection error by class and driver code without its message", () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		// Like Hyperdrive's socket error, this subclass leaves name as "Error".
		class SocketClosedError extends Error {}
		const error = Object.assign(
			new SocketClosedError("write CONNECTION_CLOSED private-host:5432"),
			{ code: "CONNECTION_CLOSED" },
		);
		logQueryFailure(
			new Error("Failed query: private", { cause: error }),
			"postgres.query",
		);
		expect(log).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				dbMessage: "Database error message omitted",
				errorName: "SocketClosedError",
				driverCode: "CONNECTION_CLOSED",
			}),
		);
		expect(JSON.stringify(log.mock.calls)).not.toContain("private");
	});

	it("names a node-postgres client error by its fixed message", () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		logQueryFailure(
			new Error("Cannot use a pool after calling end on the pool"),
			"postgres.query",
		);
		expect(log).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				dbMessage: "Cannot use a pool after calling end on the pool",
				errorName: "Error",
			}),
		);
	});

	it.each(["all", "run", "raw", "first"] as const)(
		"preserves %s results and omits values",
		async (method) => {
			const { db, database, native, result, log } = fixture();
			const sql = `SELECT "value" FROM "items" WHERE id = ? AND value = 'private''literal' AND n = 123 /* private comment */`;
			const statement = db.prepare(sql).bind("private-binding");
			const observed =
				method === "all"
					? await statement.all()
					: method === "run"
						? await statement.run()
						: method === "raw"
							? await statement.raw()
							: await statement.first();
			// first() reads through all(), the same D1 query with meta.
			expect(observed).toBe(method === "first" ? result.results[0] : result);
			expect(database.prepare).toHaveBeenCalledWith(sql);
			expect(native.bind).toHaveBeenCalledWith("private-binding");
			expect(log).toHaveBeenCalledOnce();
			const event = log.mock.calls.at(0)![0];
			expect(event).toMatchObject({
				event: "db.query.slow",
				sampleRate: 1,
				durationMs: 1_001,
				durationSource: "wall",
				operation: method,
			});
			expect(event.caller).toContain("slow-query.test.ts");
			expect(event.sqlShape).toContain('SELECT "value" FROM "items"');
			expect(JSON.stringify(event)).not.toMatch(/private|123/);
		},
	);

	it("keeps the original rejection and omits its potentially sensitive message", async () => {
		const { db, native, log } = fixture();
		const error = new Error("private-binding");
		native.all.mockImplementationOnce(async () => {
			vi.mocked(performance.now).mockReturnValue(2_000);
			throw error;
		});
		await expect(
			db.prepare("SELECT ?").bind("private-binding").all(),
		).rejects.toBe(error);
		expect(log).toHaveBeenCalledOnce();
		expect(JSON.stringify(log.mock.calls)).not.toContain("private-binding");
	});
});

describe("per-request D1 ledger", () => {
	it("writes every outcome without leaking query data or letting the sink break a request", async () => {
		const { db, native, result } = fixture(30);
		Object.assign(result.meta, { rows_written: 3 });
		vi.spyOn(console, "info").mockImplementation(() => {});
		const writeDataPoint = vi.fn();
		const analytics = {
			sink: { writeDataPoint },
			worker: "fixture-worker",
			organizationId: "org-fictional",
		};
		const label =
			"GET /items/123/abcdef0123456789/12345678-1234-1234-1234-123456789abc";
		await withD1Ledger(
			label,
			() => db.prepare("SELECT 'private-value'").all(),
			{ analytics },
		);
		expect(writeDataPoint).toHaveBeenLastCalledWith({
			indexes: ["GET /items/:id/:id/:id"],
			blobs: [
				"GET /items/:id/:id/:id",
				"fixture-worker",
				"ok",
				"org-fictional",
			],
			doubles: [1, 30, 500, 3, 1, 0, 0],
		});
		const failure = new Error("private-failure");
		await expect(
			withD1Ledger(
				"error",
				async () => {
					throw failure;
				},
				{ analytics },
			),
		).rejects.toBe(failure);
		expect(writeDataPoint.mock.calls.at(-1)![0].blobs[2]).toBe("error");
		const refused = new Error("D1 DB is overloaded");
		for (const caught of [false, true]) {
			native.all.mockRejectedValueOnce(refused);
			const result = withD1Ledger(
				"refused",
				async () => {
					const query = db.prepare("SELECT 'private-value'").all();
					return caught ? query.catch(() => "handled") : query;
				},
				{ analytics },
			);
			if (caught) expect(await result).toBe("handled");
			else await expect(result).rejects.toBe(refused);
			expect(writeDataPoint.mock.calls.at(-1)![0].blobs[2]).toBe("refused");
		}
		await withD1Ledger("GET /" + "é".repeat(100), async () => {}, {
			analytics,
		});
		expect(
			new TextEncoder().encode(writeDataPoint.mock.calls.at(-1)![0].indexes[0])
				.length,
		).toBe(95);
		expect(writeDataPoint.mock.calls.at(-1)![0].doubles).toEqual([
			0, 0, 0, 0, 0, 0, 0,
		]);
		await withD1Ledger("outer", () => withD1Ledger("job", async () => {}), {
			analytics,
		});
		expect(writeDataPoint).toHaveBeenCalledTimes(7);
		expect(JSON.stringify(writeDataPoint.mock.calls)).not.toContain("private");
		writeDataPoint.mockImplementation(() => {
			throw new Error("sink unavailable");
		});
		expect(await withD1Ledger("ok", async () => 7, { analytics })).toBe(7);
		await expect(
			withD1Ledger(
				"error",
				async () => {
					throw failure;
				},
				{ analytics },
			),
		).rejects.toBe(failure);
		expect(await withD1Ledger("local", async () => 9)).toBe(9);
	});

	it("caps a 244-call fan-out across clients and releases permits after errors", async () => {
		const { db, native, database, result } = fixture(0);
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		let active = 0;
		let peak = 0;
		let calls = 0;
		const failure = new Error("D1 failed");
		const execute = async () => {
			active += 1;
			peak = Math.max(peak, active);
			const call = calls++;
			try {
				await new Promise((resolve) => setTimeout(resolve, 0));
				if (call === 0) throw failure;
				return result;
			} finally {
				active -= 1;
			}
		};
		for (const method of ["all", "run", "raw", "first"] as const)
			native[method].mockImplementation(execute);
		database.batch.mockImplementation(async () => [await execute()]);
		const otherClient = observeD1({ ...database } as unknown as D1Database);
		const outcomes = await withD1Ledger(
			"cron maintenance",
			() =>
				Promise.allSettled(
					Array.from({ length: 244 }, (_, index) => {
						const client = index % 2 ? db : otherClient;
						const statement = client.prepare("SELECT 1");
						if (index % 5 === 0) return client.batch([statement]);
						const method = (["all", "run", "raw", "first"] as const)[
							index % 4
						]!;
						if (method === "first") return statement.first();
						if (method === "raw") return statement.raw();
						if (method === "run") return statement.run();
						return statement.all();
					}),
				),
			{ maxInFlight: 6 },
		);
		expect(peak).toBe(6);
		expect(active).toBe(0);
		expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual(
			[{ status: "rejected", reason: failure }],
		);
		expect(info.mock.calls[0]![0]).toMatchObject({
			statements: 244,
			maxInFlight: 6,
		});
	});
});
