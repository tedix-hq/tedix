import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { withD1Ledger } from "./d1-ledger";
import { d1SqlShape } from "./d1-sql-shape";
import { observeD1 } from "./slow-query";
import { withTransientD1ReadRetry } from "./utils/d1-retry";
import { logQueryFailure } from "./utils/query-failure";

function fixture(duration = 0, rowsRead = 500) {
	let clock = 0;
	vi.spyOn(performance, "now").mockImplementation(() => clock);
	// Keep random raw() probes out of the concurrency test.
	vi.spyOn(Math, "random").mockReturnValue(0.99);
	const log = vi.spyOn(console, "warn").mockImplementation(() => {});
	const result = {
		results: [{ value: 7 }],
		success: true,
		meta: { rows_read: rowsRead, rows_written: 3, duration },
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
		batch: vi.fn(async (_batch: unknown[]) => [await execute()]),
	};
	const db = observeD1(database as unknown as D1Database);
	return { db, database, native, execute, result, log };
}

afterEach(() => vi.restoreAllMocks());

describe("slow D1 observation", () => {
	it("logs a D1 cause once when the retry boundary sees its Drizzle wrapper", async () => {
		const { db, execute } = fixture();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = new Error("D1_ERROR: no such column: missing: SQLITE_ERROR");
		execute.mockRejectedValueOnce(error);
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

	it("logs valid Postgres type mismatches and omits long malformed ones", () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const message =
			'column "value" is of type public.amount[] but expression is of type double precision';
		for (const text of [message, `${message}${" ".repeat(100_000)}!`]) {
			logQueryFailure(
				Object.assign(new Error(text), { code: "42804" }),
				"postgres.query",
			);
		}
		expect(log).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ dbMessage: message, column: "value" }),
		);
		expect(log).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				dbMessage: "Postgres error message omitted",
				sqlState: "42804",
			}),
		);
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

	it("stays quiet at 1 s and 100k rows, then warns above the row limit", async () => {
		const { db, result, log } = fixture(1_000, 100_000);
		const statement = db.prepare("SELECT value FROM items");
		expect(await statement.all()).toBe(result);
		expect(log).not.toHaveBeenCalled();

		result.meta.rows_read = 100_001;
		await statement.all();
		expect(log).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				event: "db.query.large_read",
				rowsRead: 100_001,
			}),
		);
	});

	it("warns above 1 s and redacts values without changing first() results", async () => {
		const { db, database, native, result, log } = fixture(1_001);
		const sql = `SELECT "value" FROM "items" WHERE id = ? AND value = 'private''literal' AND n = 123 /* private comment */`;
		expect(await db.prepare(sql).bind("private-binding").first()).toBe(
			result.results[0],
		);
		expect(database.prepare).toHaveBeenCalledWith(sql);
		expect(native.bind).toHaveBeenCalledWith("private-binding");
		expect(log).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				caller: expect.stringContaining("slow-query.test.ts"),
				event: "db.query.slow",
				durationMs: 1_001,
				durationSource: "wall",
				operation: "first",
				sqlShape:
					'SELECT "value" FROM "items" WHERE id = ? AND value = ? AND n = ? ?',
			}),
		);
		expect(JSON.stringify(log.mock.calls)).not.toContain("private");
	});

	it("keeps the original rejection and omits its potentially sensitive message", async () => {
		const { db, execute, log } = fixture();
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = new Error("private-binding");
		execute.mockImplementationOnce(async () => {
			vi.mocked(performance.now).mockReturnValue(2_000);
			throw error;
		});
		await expect(
			db.prepare("SELECT ?").bind("private-binding").all(),
		).rejects.toBe(error);
		expect(log).toHaveBeenCalledOnce();
		expect(JSON.stringify(log.mock.calls)).not.toContain("private-binding");
		expect(errorLog).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ dbMessage: "Database error message omitted" }),
		);
	});
});

describe("D1 SQL shape", () => {
	it("preserves quoted identifiers and redacts complete literals and comments", () => {
		const sql =
			"SELECT [id 1], `a``2`, \"b\"\"3\", X'01', 'a''4', 0xFF, 1.25e-2, col9 -- note\r\n/* note */";
		expect(d1SqlShape(sql)).toBe(
			'SELECT [id 1], `a``2`, "b""3", ?, ?, ?, ?, col9 ?\r\n?',
		);
	});

	it("leaves long unclosed tokens unchanged while redacting subsequent values", () => {
		const word = "a".repeat(100_000);
		for (const opener of ["[", "/*", '"', "`", "'"]) {
			expect(d1SqlShape(`${opener}${word} 42`)).toBe(`${opener}${word} ?`);
		}
	});
});

describe("per-request D1 ledger", () => {
	it("writes every outcome without leaking query data or letting the sink break a request", async () => {
		const { db, execute } = fixture(30);
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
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
		execute.mockRejectedValueOnce(new Error("D1 DB is overloaded"));
		await withD1Ledger(
			"GET /" + "é".repeat(100),
			() =>
				db
					.prepare("SELECT 'private-value'")
					.all()
					.catch(() => {}),
			{ analytics },
		);
		expect(writeDataPoint.mock.lastCall?.[0]).toMatchObject({
			indexes: ["GET /" + "é".repeat(45)],
			blobs: [expect.any(String), "fixture-worker", "refused", "org-fictional"],
		});
		const failure = new Error("private-failure");
		const failingJob = async () => {
			throw failure;
		};
		await expect(
			withD1Ledger("outer", () => withD1Ledger("job", failingJob), {
				analytics,
			}),
		).rejects.toBe(failure);
		expect(writeDataPoint).toHaveBeenCalledWith(
			expect.objectContaining({
				blobs: ["job", "fixture-worker", "error", "org-fictional"],
			}),
		);
		expect(JSON.stringify(writeDataPoint.mock.calls)).not.toContain("private");
		writeDataPoint.mockImplementation(() => {
			throw new Error("sink unavailable");
		});
		expect(await withD1Ledger("ok", async () => 7, { analytics })).toBe(7);
		await expect(withD1Ledger("error", failingJob, { analytics })).rejects.toBe(
			failure,
		);
	});

	it("caps fan-out across clients and releases permits after errors", async () => {
		const { db, database, native, execute, result } = fixture();
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		let active = 0;
		let peak = 0;
		const failure = new Error("D1 failed");
		execute.mockRejectedValueOnce(failure).mockImplementation(async () => {
			active += 1;
			peak = Math.max(peak, active);
			await new Promise((resolve) => setTimeout(resolve, 0));
			active -= 1;
			return result;
		});
		const otherClient = observeD1({ ...database } as unknown as D1Database);
		const methods = ["all", "run", "raw", "first", "batch"] as const;
		const outcomes = await withD1Ledger(
			"cron maintenance",
			() =>
				Promise.allSettled(
					Array.from({ length: 30 }, (_, index) => {
						const client = index % 2 ? db : otherClient;
						const statement = client.prepare("SELECT 1");
						const method = methods[index % methods.length]!;
						if (method === "batch") return client.batch([statement]);
						if (method === "first") return statement.first();
						return statement[method]();
					}),
				),
			{ maxInFlight: 6 },
		);
		expect(peak).toBe(6);
		expect(database.batch).toHaveBeenCalledWith([native]);
		expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual(
			[{ status: "rejected", reason: failure }],
		);
		expect(info.mock.calls[0]![0]).toMatchObject({
			statements: 30,
			maxInFlight: 6,
		});
	});
});
