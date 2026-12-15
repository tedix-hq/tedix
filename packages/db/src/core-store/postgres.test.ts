import { EventEmitter } from "node:events";
import { expect, it } from "vite-plus/test";
import { SCOPE_CONNECTION_SPILL_MS, ScopePool } from "./postgres";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fakePool() {
	const connections: FakeClient[] = [];
	class FakeClient extends EventEmitter {
		_queryable = true;
		_ending = false;
		constructor() {
			super();
			connections.push(this);
		}
		connect(callback: (error?: Error) => void) {
			setTimeout(() => callback(), 5);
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
