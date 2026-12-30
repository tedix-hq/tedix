import { EventEmitter } from "node:events";
import { expect, it, vi } from "vite-plus/test";
import {
	CONNECT_HEDGE_MS,
	queryWithConnectRetry,
	SCOPE_CONNECTION_SPILL_MS,
	ScopePool,
} from "./postgres-pool";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("resends a SELECT once after a Hyperdrive 58000 error, never a write", async () => {
	const hyperdrive = () =>
		Object.assign(new Error("Failed to acquire a connection from the pool."), {
			code: "58000",
		});
	const read = vi
		.fn()
		.mockRejectedValueOnce(hyperdrive())
		.mockResolvedValueOnce({ rows: [["pack"]] });
	await expect(
		queryWithConnectRetry(read, "SELECT CAST(pp.definition AS text)"),
	).resolves.toEqual({ rows: [["pack"]] });
	expect(read).toHaveBeenCalledTimes(2);

	const write = vi.fn().mockRejectedValue(hyperdrive());
	await expect(
		queryWithConnectRetry(write, "UPDATE tedis SET status = $1"),
	).rejects.toMatchObject({ code: "58000" });
	expect(write).toHaveBeenCalledTimes(1);
});

it("resends a SELECT after the Workers socket reports Network connection lost, never a write", async () => {
	const lost = () =>
		new Error("Failed query: select ...", {
			cause: new Error("Network connection lost."),
		});
	for (const error of [
		new Error("Network connection lost"),
		lost(),
		new Error("Connection terminated unexpectedly"),
	]) {
		const read = vi
			.fn()
			.mockRejectedValueOnce(error)
			.mockResolvedValueOnce({ rows: [["project"]] });
		await expect(
			queryWithConnectRetry(read, 'select "id" from "projects"'),
		).resolves.toEqual({ rows: [["project"]] });
		expect(read).toHaveBeenCalledTimes(2);
	}

	const write = vi.fn().mockRejectedValue(lost());
	await expect(
		queryWithConnectRetry(write, "INSERT INTO projects VALUES ($1)"),
	).rejects.toThrow("Failed query");
	expect(write).toHaveBeenCalledTimes(1);
});

it("resends a disconnected batch once only when every statement is a SELECT", async () => {
	const setup = { sql: "SELECT set_config('statement_timeout', $1, true)" };
	const select = { sql: "  select id from projects" };
	const disconnect = new Error("Connection terminated unexpectedly");
	const read = vi
		.fn()
		.mockRejectedValueOnce(disconnect)
		.mockResolvedValueOnce([]);
	await expect(queryWithConnectRetry(read, [setup, select])).resolves.toEqual(
		[],
	);
	expect(read).toHaveBeenCalledTimes(2);

	const write = vi.fn().mockRejectedValue(disconnect);
	await expect(
		queryWithConnectRetry(write, [
			setup,
			{ sql: "DELETE FROM projects WHERE id = $1" },
			select,
		]),
	).rejects.toBe(disconnect);
	expect(write).toHaveBeenCalledTimes(1);
});

it("does not resend a query once its pool closed", async () => {
	const read = vi
		.fn()
		.mockRejectedValue(new Error("timeout exceeded when trying to connect"));
	await expect(
		queryWithConnectRetry(read, "SELECT 1", () => false),
	).rejects.toThrow("timeout exceeded when trying to connect");
	expect(read).toHaveBeenCalledTimes(1);
});

function fakePool(
	connectMs: (index: number) => number = () => 5,
	connectFails: (index: number) => boolean = () => false,
) {
	const connections: FakeClient[] = [];
	class FakeClient extends EventEmitter {
		_queryable = true;
		_ending = false;
		constructor() {
			super();
			connections.push(this);
		}
		connect(callback: (error?: Error) => void) {
			const index = connections.indexOf(this);
			setTimeout(
				() =>
					callback(
						connectFails(index) ? new Error("connect failed") : undefined,
					),
				connectMs(index),
			);
		}
		query(
			_text: string,
			_values: unknown,
			callback: (error: Error | undefined, result: unknown) => void,
		) {
			setTimeout(() => callback(undefined, { rows: [] }), 10);
		}
		end(callback?: () => void) {
			this._ending = true;
			callback?.();
		}
	}
	const pool = new ScopePool({ max: 3, Client: FakeClient as never });
	return { pool, connections };
}

it("reuses a speculative connection and drains it even when the check refuses", async () => {
	const { pool, connections } = fakePool();
	pool.preconnect();
	expect(connections).toHaveLength(1);
	await pool.query("select 1");
	expect(connections).toHaveLength(1);
	await pool.drainAndEnd();

	const refused = fakePool();
	refused.pool.preconnect();
	await refused.pool.drainAndEnd();
	expect(refused.connections[0]?._ending).toBe(true);
});

it("runs overlapping short queries on the open connection", async () => {
	const { pool, connections } = fakePool();
	await Promise.all([pool.query("select 1"), pool.query("select 2")]);
	await Promise.all([pool.query("select 3"), pool.query("select 4")]);
	expect(connections).toHaveLength(1);
	await pool.end();
});

it("opens another connection when the open one stays busy", async () => {
	const { pool, connections } = fakePool();
	const held = await pool.connect();
	const startedAt = Date.now();
	await pool.query("select 1");
	expect(connections).toHaveLength(2);
	expect(Date.now() - startedAt).toBeGreaterThanOrEqual(
		SCOPE_CONNECTION_SPILL_MS - 5,
	);
	held.release();
	await delay(0);
	await pool.end();
});

it("races a second connection against one that is slow to connect", async () => {
	const { pool, connections } = fakePool((index) => (index === 0 ? 800 : 5));
	const startedAt = Date.now();
	await pool.query("select 1");
	expect(connections).toHaveLength(2);
	expect(Date.now() - startedAt).toBeLessThan(CONNECT_HEDGE_MS + 200);
	await pool.end();
});

it("takes a freed connection while its own is still connecting", async () => {
	const { pool, connections } = fakePool((index) => (index === 0 ? 5 : 1_500));
	const held = await pool.connect();
	const startedAt = Date.now();
	const waiting = [pool.query("select 1"), pool.query("select 2")];
	await delay(SCOPE_CONNECTION_SPILL_MS + 50);
	held.release();
	await Promise.all(waiting);
	expect(Date.now() - startedAt).toBeLessThan(CONNECT_HEDGE_MS + 300);
	expect(connections).toHaveLength(3);
	await pool.drainAndEnd();
});

it.each([
	["connects late", false, false],
	["fails", true, false],
	["is still connecting when the pool ends", false, true],
])(
	"leaves no connection open when a losing attempt %s",
	async (_, fails, endFirst) => {
		// The third connection wins; the first two are the slow losers.
		const { pool, connections } = fakePool(
			(index) => (index === 2 ? 5 : 900),
			(index) => fails && index !== 2,
		);
		await pool.query("select 1");
		expect(connections).toHaveLength(3);
		if (endFirst) void pool.end();
		else await pool.drainAndEnd();
		await delay(1_000);
		expect(pool.totalCount).toBe(0);
		expect(pool.waitingCount).toBe(0);
		// A connection that failed was never open.
		expect(connections.filter((c) => !c._ending)).toHaveLength(fails ? 2 : 0);
	},
);

it("does not race a connection that connects promptly", async () => {
	const { pool, connections } = fakePool();
	await pool.query("select 1");
	await delay(CONNECT_HEDGE_MS + 20);
	expect(connections).toHaveLength(1);
	await pool.end();
});

it("closes after a rejected Promise.all once its siblings and resends settle", async () => {
	const { pool, connections } = fakePool();
	const failures: unknown[] = [];
	// A sibling that keeps querying after its first read settles.
	const sibling = async () => {
		await pool.query("select 1");
		await pool.query("select 2");
	};
	// A sibling whose first attempt never reached Postgres and is resent.
	let attempts = 0;
	const resent = pool.track(
		queryWithConnectRetry(
			() =>
				++attempts === 1
					? delay(5).then(() => {
							throw new Error("timeout exceeded when trying to connect");
						})
					: pool.query("select 3"),
			"select 3",
			() => !pool.ending,
			false,
		),
	);
	const siblings = [sibling(), resent].map((p) =>
		p.catch((error: unknown) => failures.push(error)),
	);
	await expect(
		Promise.all([Promise.reject(new Error("first failure")), ...siblings]),
	).rejects.toThrow("first failure");
	await pool.drainAndEnd();
	await Promise.all(siblings);
	expect(failures).toEqual([]);
	expect(attempts).toBe(2);
	expect(pool.ending).toBe(true);
	expect(connections.every((client) => client._ending)).toBe(true);
});
