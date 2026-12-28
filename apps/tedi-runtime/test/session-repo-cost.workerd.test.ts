import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { Agent } from "agents";
import { expect, it } from "vite-plus/test";
import { ensureSessionEntriesTables } from "@tedix/db/session-entries-store/store";
import { TediSessionRepo } from "@tedix/tedi-session/session-repo";
import { readSessionStore } from "../src/session-store-census";
import { upgradeSessionStore } from "../src/session-store-upgrade";
import { readStoreInventory } from "../src/workspace-store-census";

const namespace = (env as unknown as { PI_TEST: DurableObjectNamespace })
	.PI_TEST;

function measure(sql: SqlStorage, query: string, values: SqlStorageValue[]) {
	const cursor = sql.exec(query, ...values);
	const rows = cursor.toArray();
	return { rows, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten };
}

/**
 * The repo over this object's storage, with the compaction projection's
 * statement measured as it runs (the cursor is consumed here, so the repo
 * gets its rows from the measurement).
 */
function fixture(storage: DurableObjectStorage, limit = 40) {
	const sql = storage.sql;
	let projection:
		| (ReturnType<typeof measure> & {
				query: string;
				values: SqlStorageValue[];
		  })
		| undefined;
	const exec = (query: string, ...values: SqlStorageValue[]) => {
		if (!query.trimStart().startsWith("WITH latest_compactions AS"))
			return sql.exec(query, ...values);
		const measured = measure(sql, query, values);
		projection = { ...measured, query, values };
		return { toArray: () => measured.rows };
	};
	const runner = {
		sql: { exec },
		transactionSync: <T>(closure: () => T) => storage.transactionSync(closure),
	};
	const repo = new TediSessionRepo({
		storage: runner,
		readDurable: async () => ({ entries: [], compaction: null }),
		maxRecentTurns: limit,
	});
	repo.listTurns();
	return {
		repo,
		compare() {
			const turns = repo.listTurns();
			expect(projection).toBeDefined();
			const current = projection!;
			const baselineQuery = current.query.replace(
				"latest_compactions AS MATERIALIZED (",
				"latest_compactions AS (",
			);
			expect(baselineQuery).not.toBe(current.query);
			return {
				turns,
				current,
				baseline: measure(sql, baselineQuery, current.values),
			};
		},
	};
}

it("reuses the compaction projection across both branches with fewer DO rows read", async () => {
	const stub = namespace.get(namespace.idFromName(crypto.randomUUID()));
	const reads = await runInDurableObject(stub, async (_agent, state) => {
		const f = fixture(state.storage);
		state.storage.transactionSync(() => {
			for (let session = 0; session < 30; session++) {
				for (let message = 0; message < 200; message++)
					state.storage.sql.exec(
						"INSERT INTO session_entries (id,session_key,type,role,content,ts) VALUES (?,?,'message','user',?,?)",
						`message-${session}-${message}`,
						`session-${session}`,
						`content-${session}-${message}`,
						session * 1_000 + message,
					);
				for (let compaction = 0; compaction < 6; compaction++)
					state.storage.sql.exec(
						"INSERT INTO session_entries (id,session_key,type,role,content,ts,first_kept_entry_id) VALUES (?,?,'compaction','assistant',?,?,?)",
						`compaction-${session}-${compaction}`,
						`session-${session}`,
						`summary-${session}-${compaction}`,
						session * 1_000 + 190 + compaction,
						`message-${session}-${50 + compaction * 20}`,
					);
			}
		});
		const { current, baseline, turns } = f.compare();
		expect(current.rows).toEqual(baseline.rows);
		expect(turns).toHaveLength(40);
		expect(turns[0]?.content).toBe("content-29-160");
		expect(turns.at(-1)?.content).toBe("content-29-199");
		expect(current.rowsWritten).toBe(0);
		expect(baseline.rowsWritten).toBe(0);
		expect(current.rowsRead).toBeLessThan(baseline.rowsRead);
		return {
			baseline: baseline.rowsRead,
			materialized: current.rowsRead,
		};
	});
	console.log("session projection DO rowsRead", reads);
});

it("preserves latest-marker ties, scoped boundaries, missing boundaries and global limits", async () => {
	const stub = namespace.get(namespace.idFromName(crypto.randomUUID()));
	await runInDurableObject(stub, async (_agent, state) => {
		const f = fixture(state.storage);
		const insert = (
			id: string,
			session: string,
			type: string,
			ts: number,
			boundary: string | null = null,
		) =>
			state.storage.sql.exec(
				"INSERT INTO session_entries (id,session_key,type,role,content,ts,first_kept_entry_id) VALUES (?,?,?,'assistant',?,?,?)",
				id,
				session,
				type,
				id,
				ts,
				boundary,
			);
		insert("before", "compacted", "message", 10);
		insert("kept", "compacted", "message", 30);
		insert("after", "compacted", "message", 40);
		insert("marker-a", "compacted", "compaction", 100, "before");
		insert("marker-z", "compacted", "compaction", 100, "kept");
		for (const [session, ts, boundary] of [
			["foreign", 150, "kept"],
			["missing", 200, "absent"],
			["wrong-type", 300, "branch"],
			["null", 400, null],
		] as const) {
			insert(`${session}-before`, session, "message", ts - 1);
			insert(`${session}-after`, session, "message", ts + 1);
			insert(`${session}-summary`, session, "compaction", ts, boundary);
		}
		insert("branch", "wrong-type", "branch_summary", 1);
		insert("tie-a", "tie-session-a", "message", 500);
		insert("tie-b", "tie-session-b", "message", 500);
		insert("newest", "uncompacted", "message", 501);
		const { current, baseline, turns } = f.compare();
		const sorted = (rows: Record<string, SqlStorageValue>[]) =>
			[...rows].sort((a, b) =>
				String(a.content).localeCompare(String(b.content)),
			);
		expect(sorted(current.rows)).toEqual(sorted(baseline.rows));
		expect(turns.map((turn) => turn.content).sort()).toEqual(
			[
				"marker-z",
				"kept",
				"after",
				"foreign-summary",
				"foreign-after",
				"missing-summary",
				"missing-after",
				"wrong-type-summary",
				"wrong-type-after",
				"null-summary",
				"null-after",
				"tie-a",
				"tie-b",
				"newest",
			].sort(),
		);
		const bounded = fixture(state.storage, 2).compare();
		// Equal timestamps have no specified cross-session tie-breaker.
		for (const rows of [bounded.current.rows, bounded.baseline.rows]) {
			expect(rows).toHaveLength(2);
			expect(rows[0]?.content).toBe("newest");
			expect(["tie-a", "tie-b"]).toContain(rows[1]?.content);
		}
	});
});

it("records the session baseline and rolls back changes to existing rows", async () => {
	const stub = namespace.get(namespace.idFromName(crypto.randomUUID()));
	await runInDurableObject(stub, async (_agent, state) => {
		const sql = state.storage.sql;
		sql.exec("DROP TABLE IF EXISTS session_entries");
		sql.exec("DROP TABLE IF EXISTS __drizzle_migrations");
		sql.exec(
			"CREATE TABLE session_entries (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, parent_id TEXT, type TEXT DEFAULT 'message' NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, idempotency_key TEXT, ts INTEGER NOT NULL, first_kept_entry_id TEXT, tokens_before INTEGER, model_provider TEXT, model_id TEXT)",
		);
		sql.exec(
			"INSERT INTO session_entries (id, session_key, parent_id, type, role, content, idempotency_key, ts) VALUES ('a','s',NULL,'message','user','hi',NULL,1),('b','s','a','message','assistant','yo','k',2)",
		);
		const rows = () =>
			sql.exec("SELECT * FROM session_entries ORDER BY id").toArray();
		const before = rows();
		expect(readSessionStore(state.storage)).toStrictEqual({
			state: "predates_chain",
			entries: 2,
			owner: null,
		});
		const rejected = upgradeSessionStore(state.storage, (db) => {
			ensureSessionEntriesTables(db);
			sql.exec("UPDATE session_entries SET content = 'x' WHERE id = 'b'");
		});
		expect(rejected.state).toBe("not_preserved");
		expect(rows()).toStrictEqual(before);
		expect(upgradeSessionStore(state.storage)).toStrictEqual({
			state: "upgraded",
			entriesBefore: 2,
			entriesAfter: 2,
		});
		expect(rows()).toMatchObject(before);
		expect(upgradeSessionStore(state.storage).state).toBe("current");
		sql.exec(
			"CREATE TABLE IF NOT EXISTS cf_agents_state (id TEXT PRIMARY KEY, state TEXT)",
		);
		sql.exec(
			"INSERT OR REPLACE INTO cf_agents_state (id, state) VALUES ('cf_state_row_id', ?)",
			JSON.stringify({ tediId: "tedi-1", orgId: "org-1" }),
		);
		expect(readSessionStore(state.storage)).toStrictEqual({
			state: "current",
			entries: 2,
			owner: { tediId: "tedi-1", orgId: "org-1" },
		});
	});
});

it("counts a real object store's tables, keys and learned notes", async () => {
	const stub = namespace.get(namespace.idFromName("store-inventory"));
	await runInDurableObject(stub, async (instance, state) => {
		state.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS crystallization_patterns (id TEXT)",
		);
		state.storage.sql.exec(
			"INSERT INTO crystallization_patterns VALUES ('a'), ('b')",
		);
		// A stored key also creates Cloudflare's own table, which must be skipped.
		state.storage.kv.put("browser:takeover:gate", {});
		await state.storage.put("action-receipts:run-1:event-1", []);
		// The SDK's own scheduler, so a change of where it keeps schedules shows.
		await (instance as unknown as Agent).schedule(
			600,
			"onCronFire" as keyof Agent,
			{ name: "chat-reminder-a" },
		);
		await state.storage.put("tedix:pi:maintenance:fire:op-1", {});
		const inventory = readStoreInventory(state.storage);
		expect(inventory).toMatchObject({
			learnedNotes: 2,
			pendingReminders: 1,
			openHandoffs: 1,
			toolReplayRecords: 1,
		});
		expect(inventory.tables).toContain("crystallization_patterns=2");
		expect(inventory.keys).toEqual(
			expect.arrayContaining([
				"action-receipts=1",
				"browser=1",
				"tedix:pi:maintenance:fire=1",
			]),
		);
	});
});
