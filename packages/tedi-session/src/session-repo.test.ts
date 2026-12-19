/**
 * Offline test for the append-only `TediSessionRepo` over a real in-memory
 * `node:sqlite` database behind the Durable Object storage shape.
 * Run: `bun run src/session-repo.test.ts`.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SessionHarness } from "./session-harness";
import { TediSessionRepo } from "./session-repo";
import { deriveIdempotencyKey } from "./session-turns";

type Storage = ConstructorParameters<typeof TediSessionRepo>[0]["storage"];
type Bound = Parameters<ReturnType<DatabaseSync["prepare"]>["all"]>;
type Query = { sql: string; bound: Bound; bodyRows: number };

/**
 * The Durable Object storage slice drizzle-orm/durable-sqlite drives
 * (`sql.exec` cursors with `toArray`/`raw`, and `transactionSync`) over
 * `node:sqlite`, recording each statement.
 */
function recordingStorage(db: DatabaseSync, queries: Query[]): Storage {
	const exec = (query: string, ...params: unknown[]) => {
		const statement = db.prepare(query);
		const bound = params.map((value) =>
			typeof value === "boolean" ? Number(value) : value,
		) as Bound;
		const verb = query.trimStart().split(/\s+/, 1)[0]!.toUpperCase();
		const rows =
			verb === "SELECT" ||
			verb === "WITH" ||
			verb === "PRAGMA" ||
			/\bRETURNING\b/i.test(query)
				? (statement.all(...bound) as Record<string, unknown>[])
				: (statement.run(...bound), []);
		queries.push({
			sql: query,
			bound,
			bodyRows: rows[0] && Object.hasOwn(rows[0], "content") ? rows.length : 0,
		});
		return {
			toArray: () => rows,
			raw: () => {
				const values = rows.map((row) => Object.values(row));
				const iterator = values[Symbol.iterator]();
				return Object.assign(iterator, { toArray: () => values });
			},
		};
	};
	return {
		sql: { exec },
		transactionSync<T>(closure: () => T): T {
			db.exec("BEGIN");
			try {
				const result = closure();
				db.exec("COMMIT");
				return result;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
	};
}

function createStore() {
	const db = new DatabaseSync(":memory:");
	const queries: Query[] = [];
	const storage = recordingStorage(db, queries);
	const openRepo = () =>
		new TediSessionRepo({
			storage,
			readDurable: async () => ({ entries: [], compaction: null }),
		});
	return { db, queries, openRepo };
}

// Telemetry must not fetch transcript bodies, even from its own session.
{
	const { queries, openRepo } = createStore();
	const repo = openRepo();
	repo.appendTurn({
		sessionKey: "wake",
		role: "user",
		content: "x".repeat(128_000),
		ts: 1,
	});
	repo.appendTurn({
		sessionKey: "other",
		role: "assistant",
		content: "other",
		ts: 2,
	});
	queries.length = 0;
	assert.deepEqual(repo.latestMessageHeader("wake"), { role: "user", ts: 1 });
	assert.equal(queries.length, 1);
	assert.equal(queries[0]?.bodyRows, 0);
}

// An interrupted column-add migration resumes without losing stored rows.
{
	const { db, openRepo } = createStore();
	db.exec(`CREATE TABLE session_entries (
		id TEXT PRIMARY KEY, session_key TEXT NOT NULL, parent_id TEXT,
		type TEXT NOT NULL DEFAULT 'message', role TEXT NOT NULL,
		content TEXT NOT NULL, idempotency_key TEXT, ts INTEGER NOT NULL,
		first_kept_entry_id TEXT, tokens_before INTEGER);
		INSERT INTO session_entries
		(id, session_key, type, role, content, idempotency_key, ts)
		VALUES ('original', 'chat:old', 'message', 'user', 'Keep this message', 'old:1', 1);
		INSERT INTO session_entries
		(id, session_key, parent_id, type, role, content, ts, first_kept_entry_id, tokens_before)
		VALUES ('summary', 'chat:old', 'original', 'compaction', 'assistant', 'Keep this summary', 2, 'original', 100);`);
	openRepo().listTurns();
	const reopened = openRepo();
	assert.equal(
		reopened.findTurnByIdempotencyKey("chat:old", "old:1")?.content,
		"Keep this message",
	);
	assert.deepEqual(
		reopened
			.getBranch("chat:old")
			.map((entry) => [
				entry.content,
				entry.firstKeptEntryId,
				entry.tokensBefore,
			]),
		[
			["Keep this message", undefined, undefined],
			["Keep this summary", "original", 100],
		],
	);
	db.close();
}

// A settlement probe must match the ledger key and session. Retrying with a
// new timestamp after reopening the repo must leave the first write intact.
{
	const { db, openRepo } = createStore();
	const repo = openRepo();
	const harness = new SessionHarness(repo);
	const runId = "tedi-1:mcp:req-42";
	const ledgerKey = "tedi-1:mcp:req-42:2";
	harness.appendTurn(
		"chat:A",
		{ role: "assistant", content: "other turn", ts: 5 },
		deriveIdempotencyKey("tedi-1:mcp:req-41", "assistant"),
	);
	harness.appendTurn(
		"chat:B",
		{ role: "assistant", content: "other session", ts: 6 },
		ledgerKey,
	);
	assert.equal(
		repo.findTurnByIdempotencyKey("chat:A", ledgerKey),
		null,
		"neither another key nor another session settles this turn",
	);
	const reply = { role: "assistant", content: "reply", ts: 7 } as const;
	const key = deriveIdempotencyKey(runId, "assistant");
	assert.equal(harness.appendTurn("chat:A", reply, key), true);

	const reopened = openRepo();
	assert.equal(
		new SessionHarness(reopened).appendTurn(
			"chat:A",
			{ ...reply, ts: 250 },
			key,
		),
		false,
	);
	assert.deepEqual(reopened.findTurnByIdempotencyKey("chat:A", ledgerKey), {
		...reply,
		sessionKey: "chat:A",
	});
	assert.deepEqual(
		reopened.listTurns().map((turn) => turn.ts),
		[5, 6, 7],
		"the retry did not add a turn to the history",
	);
	db.close();
}

// Compaction persists the summary and keeps the original messages recoverable.
{
	const { db, openRepo } = createStore();
	const repo = openRepo();
	const messages = [
		"first question",
		"first reply",
		"next question",
		"next reply",
	];
	for (const [index, content] of messages.entries()) {
		repo.appendTurn({
			role: index % 2 === 0 ? "user" : "assistant",
			content,
			sessionKey: "chat:A",
			ts: index + 1,
		});
	}
	await repo.compactSession("chat:A", async () => "summary", {
		keepRecentTokens: 0,
	});

	const reopened = openRepo();
	assert.deepEqual(
		reopened
			.listTurns()
			.map(({ sessionKey, content }) => [sessionKey, content]),
		[
			["chat:A", "summary"],
			["chat:A", "next question"],
			["chat:A", "next reply"],
		],
	);
	assert.deepEqual(
		reopened.getBranch("chat:A").map((entry) => entry.content),
		[...messages, "summary"],
	);
	db.close();
}

// A long, previously compacted session must not reload its historical bodies
// to validate the source, choose a new cut, append the marker or hash refs.
{
	const { db, queries, openRepo } = createStore();
	const repo = openRepo();
	for (let ts = 1; ts <= 240; ts++) {
		repo.appendTurn({
			sessionKey: "long",
			role: "user",
			ts,
			content: `turn ${ts}`,
		});
	}
	repo.appendCompaction("long", {
		summary: "older turns",
		firstKeptEntryId: "long:238:user",
		tokensBefore: 500,
	});
	const before = repo.getBranchFingerprint("long");
	repo.appendTurn({
		sessionKey: "long",
		role: "user",
		ts: 241,
		content: "new turn",
	});
	queries.length = 0;
	assert.notDeepEqual(repo.getBranchFingerprint("long"), before);
	assert.ok(
		queries.every((query) => query.bodyRows === 0),
		"fingerprinting did not load message bodies",
	);
	const result = await repo.compactSession(
		"long",
		async (entries, previous) => {
			assert.deepEqual(
				[previous, ...entries.map((entry) => entry.content)],
				["older turns", "turn 238", "turn 239", "turn 240"],
			);
			return "updated summary";
		},
		{ keepRecentTokens: 0, maxSummaryInputBytes: 1000 },
	);
	assert.equal(result?.checkpoint?.contextSources.length, 200);
	assert.equal(result?.checkpoint?.truncated, true);
	assert.equal(result?.checkpoint?.coveredThroughEntryId, "long:240:user");
	const bodyRows = queries.reduce((total, query) => total + query.bodyRows, 0);
	assert.ok(bodyRows < 240, `compaction loaded ${bodyRows} body rows`);
	db.close();
}

// The recent window and the compaction probe read an index, not every stored
// message body: a turn reads them several times and the log is never pruned.
{
	const { db, queries, openRepo } = createStore();
	openRepo().listTurns();
	for (const type of ["message", "compaction"]) {
		const query = queries.find(
			(query) => /^select /i.test(query.sql) && query.bound.includes(type),
		);
		assert.ok(query, `expected a read for ${type} entries`);
		const plan = db
			.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
			.all(...query.bound);
		assert.ok(
			plan.every((step) => !/^SCAN session_entries/.test(String(step.detail))),
			`${type} read scans the table: ${plan.map((step) => step.detail).join("; ")}`,
		);
	}
	db.close();
}

console.log("session-repo.test.ts: all assertions passed");
