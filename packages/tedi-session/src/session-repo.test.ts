/**
 * Offline test for the append-only `TediSessionRepo` over a real in-memory
 * `node:sqlite` database behind the Durable Object storage shape.
 * Run: `bun run src/session-repo.test.ts`.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type {
	TediSessionContextEntry,
	TediSessionDurableState,
} from "./session-harness";
import { SessionHarness } from "./session-harness";
import { branchFingerprint } from "./session-branch";
import { TediSessionRepo } from "./session-repo";
import { deriveIdempotencyKey } from "./session-turns";

interface StoredRow {
	id: string;
	session_key: string;
	parent_id: string | null;
	type: string;
	role: string;
	content: string;
	idempotency_key: string | null;
	ts: number;
	first_kept_entry_id: string | null;
	tokens_before: number | null;
	model_provider: string | null;
	model_id: string | null;
}

type Storage = ConstructorParameters<typeof TediSessionRepo>[0]["storage"];
type Bound = Parameters<ReturnType<DatabaseSync["prepare"]>["all"]>;

/**
 * The Durable Object storage slice drizzle-orm/durable-sqlite drives
 * (`sql.exec` cursors with `toArray`/`raw`, and `transactionSync`) over
 * `node:sqlite`, recording each statement.
 */
function recordingStorage(db: DatabaseSync, queries: string[] = []): Storage {
	const exec = (query: string, ...params: unknown[]) => {
		queries.push(query);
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

function createStore(): { storage: Storage; rows: StoredRow[] } {
	const db = new DatabaseSync(":memory:");
	const read = (): StoredRow[] => {
		try {
			return db
				.prepare("SELECT * FROM session_entries")
				.all() as unknown as StoredRow[];
		} catch {
			return [];
		}
	};
	const rows = new Proxy([] as StoredRow[], {
		get(_target, property) {
			const current = read();
			const value = Reflect.get(current, property);
			return typeof value === "function" ? value.bind(current) : value;
		},
	});
	return { storage: recordingStorage(db), rows };
}

const noDurable = async (): Promise<TediSessionDurableState> => ({
	entries: [],
	compaction: null,
});

// An interrupted column-add migration resumes without losing stored rows.
{
	const existingColumns = 2;
	const db = new DatabaseSync(":memory:");
	try {
		db.exec(`CREATE TABLE session_entries (
			id TEXT PRIMARY KEY, session_key TEXT NOT NULL, parent_id TEXT,
			type TEXT NOT NULL DEFAULT 'message', role TEXT NOT NULL,
			content TEXT NOT NULL, idempotency_key TEXT, ts INTEGER NOT NULL)`);
		const definitions = [
			"first_kept_entry_id TEXT",
			"tokens_before INTEGER",
			"model_provider TEXT",
			"model_id TEXT",
		];
		for (const definition of definitions.slice(0, existingColumns))
			db.exec(`ALTER TABLE session_entries ADD COLUMN ${definition}`);
		db.exec(`INSERT INTO session_entries
			(id, session_key, type, role, content, idempotency_key, ts)
			VALUES ('original', 'chat:old', 'message', 'user', 'Keep this message', 'old:1', 1)`);
		db.exec(`INSERT INTO session_entries
			(id, session_key, parent_id, type, role, content, ts, first_kept_entry_id, tokens_before)
			VALUES ('summary', 'chat:old', 'original', 'compaction', 'assistant', 'Keep this summary', 2, 'original', 100)`);
		const before = db
			.prepare("SELECT * FROM session_entries ORDER BY ts")
			.all();
		const queries: string[] = [];
		const storage = recordingStorage(db, queries);
		new TediSessionRepo({ storage, readDurable: noDurable }).listTurns();
		assert.equal(
			queries.filter((q) => q.startsWith("ALTER TABLE")).length,
			4 - existingColumns,
		);
		assert.deepEqual(
			db
				.prepare(`SELECT name FROM pragma_table_info('session_entries')
			WHERE name IN ('first_kept_entry_id', 'tokens_before', 'model_provider', 'model_id')`)
				.all().length,
			4,
		);
		const after = db.prepare("SELECT * FROM session_entries ORDER BY ts").all();
		assert.equal(after.length, before.length);
		for (let row = 0; row < before.length; row++) {
			for (const [key, value] of Object.entries(before[row]!))
				assert.equal(
					after[row]![key],
					value,
					`preserves ${key} with ${existingColumns} columns`,
				);
		}
		assert.ok(
			new TediSessionRepo({ storage, readDurable: noDurable })
				.getBranch("chat:old")
				.some((entry) => entry.id === "original"),
			`reads the preserved message with ${existingColumns} columns`,
		);
		queries.length = 0;
		new TediSessionRepo({ storage, readDurable: noDurable }).listTurns();
		assert.equal(
			queries.filter((q) => q.startsWith("ALTER TABLE")).length,
			0,
			"restart never re-adds columns",
		);
	} finally {
		db.close();
	}
}

// ── harness→repo key threading: appendTurn(turn, key) must NOT drop the key ──
// Regression guard for the silent key drop: the harness calls
// `backend.appendTurn(turn, idempotencyKey)`, and a one-parameter repo
// implementation type-checked (structural typing) while discarding the key at
// runtime — every harness append landed with idempotency_key = NULL and a
// retried turn (different ts) double-inserted.
{
	const { storage, rows } = createStore();
	const repo = new TediSessionRepo({ storage, readDurable: noDurable });
	const harness = new SessionHarness(repo);
	const key = deriveIdempotencyKey("tedi-1:mcp:req-7", "assistant");
	const first = harness.appendTurn(
		"chat:A",
		{ role: "assistant", content: "reply", ts: 100 },
		key,
	);
	assert.equal(first, true, "harness keyed append inserts");
	assert.equal(
		rows.filter((r) => r.idempotency_key === key).length,
		1,
		"the idempotency key reaches the row (not dropped at the backend boundary)",
	);
	// Redelivery with a DIFFERENT ts (retry re-stamps Date.now()) must still
	// dedup on the key — the exact scenario the PK-only fallback failed.
	const retry = harness.appendTurn(
		"chat:A",
		{ role: "assistant", content: "reply", ts: 250 },
		key,
	);
	assert.equal(retry, false, "keyed redelivery with a new ts is a no-op");
	assert.equal(repo.listTurns().length, 1, "one row despite the ts drift");
}

// ── findTurnByIdempotencyKey: exact-keyed settle probe ───────────────────────
{
	const { storage } = createStore();
	const repo = new TediSessionRepo({ storage, readDurable: noDurable });
	const runId = "tedi-1:mcp:req-42";
	const assistantKey = deriveIdempotencyKey(runId, "assistant");
	assert.equal(
		repo.findTurnByIdempotencyKey("chat:A", assistantKey),
		null,
		"absent key → null (turn not settled yet)",
	);
	// A DIFFERENT turn's assistant reply in the same session must NOT satisfy
	// the probe (the heuristic-scan failure mode this method exists to avoid).
	repo.appendTurnWithKey(
		{ role: "assistant", content: "other turn", sessionKey: "chat:A", ts: 5 },
		deriveIdempotencyKey("tedi-1:mcp:req-41", "assistant"),
	);
	assert.equal(
		repo.findTurnByIdempotencyKey("chat:A", assistantKey),
		null,
		"a concurrent turn's assistant row does not match",
	);
	// Same key in a DIFFERENT session must not match either.
	repo.appendTurnWithKey(
		{
			role: "assistant",
			content: "other session",
			sessionKey: "chat:B",
			ts: 6,
		},
		assistantKey,
	);
	assert.equal(
		repo.findTurnByIdempotencyKey("chat:A", assistantKey),
		null,
		"same key in another session does not match",
	);
	repo.appendTurnWithKey(
		{
			role: "assistant",
			content: "THE reply",
			sessionKey: "chat:A",
			ts: 7,
		},
		assistantKey,
	);
	const found = repo.findTurnByIdempotencyKey("chat:A", assistantKey);
	assert.equal(found?.content, "THE reply", "keyed row found once committed");
}

// ── Repo: compactSession appends a marker; non-destructive; projected read ────
{
	const { storage, rows } = createStore();
	const repo = new TediSessionRepo({
		storage,
		readDurable: noDurable,
		keepRecentTokens: 25,
	});
	// 6 turns of length-40 content ⇒ 10 tokens each.
	for (let i = 1; i <= 6; i++) {
		repo.appendTurn({
			role: i % 2 ? "user" : "assistant",
			content: "y".repeat(40),
			sessionKey: "chat:A",
			ts: i,
		});
	}
	const beforeCount = rows.length;
	let summarizedHead: TediSessionContextEntry[] = [];
	await repo.compactSession("chat:A", async (head) => {
		summarizedHead = head;
		return "COMPACTED";
	});
	// Append-only: original 6 message rows retained, exactly one compaction added.
	assert.equal(
		rows.filter((r) => r.type === "message").length,
		6,
		"originals retained",
	);
	assert.equal(
		rows.filter((r) => r.type === "compaction").length,
		1,
		"one compaction marker",
	);
	assert.equal(rows.length, beforeCount + 1);
	assert.ok(summarizedHead.length > 0, "summarizer received the head span");

	// listTurns now returns the PROJECTED branch: summary first, then kept tail.
	const turns = repo.listTurns();
	assert.equal(
		turns[0]?.content,
		"COMPACTED",
		"projected view leads with the summary",
	);
	assert.ok(
		turns.every((t) => t.sessionKey === "chat:A"),
		"projected turns keep their session key",
	);
	// The summary is surfaced and the pre-cut originals are skipped at read-time.
	const projectedContents = turns.map((t) => t.content);
	assert.ok(projectedContents.includes("COMPACTED"));
	assert.ok(
		projectedContents.length < 6 + 1,
		"some pre-cut turns are skipped from the view",
	);

	// The compaction journal identifies the branch by fingerprint, not a copy.
	const branch = repo.getBranch("chat:A");
	assert.deepEqual(
		branch.map((e) => e.ts),
		[...branch.map((e) => e.ts)].sort((a, b) => a - b),
		"branch stays root-first",
	);
	const before = branchFingerprint(branch);
	assert.deepEqual(repo.getBranchFingerprint("chat:A"), before);
	assert.equal(before.entries, 7);
	repo.appendTurn({
		role: "user",
		content: "later",
		sessionKey: "chat:A",
		ts: 7,
	});
	assert.notDeepEqual(
		branchFingerprint(repo.getBranch("chat:A")),
		before,
		"an appended turn changes the fingerprint",
	);
}

// A long, previously compacted session must not reload its historical bodies
// to validate the source, choose a new cut, append the marker or hash refs.
{
	const db = new DatabaseSync(":memory:");
	const queries: string[] = [];
	const repo = new TediSessionRepo({
		storage: recordingStorage(db, queries),
		readDurable: noDurable,
	});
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
	repo.appendTurn({
		sessionKey: "long",
		role: "user",
		ts: 241,
		content: "new turn",
	});
	queries.length = 0;
	repo.getBranchFingerprint("long");
	assert.ok(queries.every((query) => !query.includes('"content"')));
	const result = await repo.compactSession(
		"long",
		async (entries, previous) => {
			assert.equal(previous, "older turns");
			assert.deepEqual(
				entries.map((entry) => entry.ts),
				[238, 239, 240],
			);
			return "updated summary";
		},
		{ keepRecentTokens: 0, maxSummaryInputBytes: 1000 },
	);
	assert.equal(result?.checkpoint?.contextSources.length, 200);
	assert.equal(result?.checkpoint?.truncated, true);
	assert.equal(result?.checkpoint?.coveredThroughEntryId, "long:240:user");
	const bodyReads = queries.filter((query) =>
		/^select .*"content"/i.test(query),
	);
	assert.ok(
		bodyReads.length > 0 && bodyReads.length < 240,
		`read ${bodyReads.length} bodies`,
	);
	assert.ok(
		bodyReads.every((query) =>
			/where "session_entries"\."id" = \?/i.test(query),
		),
	);
	db.close();
}

// The recent window and the compaction probe read an index, not every stored
// message body: a turn reads them several times and the log is never pruned.
{
	const db = new DatabaseSync(":memory:");
	const queries: string[] = [];
	new TediSessionRepo({
		storage: recordingStorage(db, queries),
		readDurable: noDurable,
	}).listTurns();
	const reads = queries.filter(
		(query) =>
			/^select /i.test(query) &&
			/from "session_entries"/i.test(query) &&
			/"type" = \?/i.test(query),
	);
	assert.ok(reads.length >= 2, "window and compaction reads were issued");
	for (const query of reads) {
		const placeholders = Array<string | number>(
			query.match(/\?/g)?.length ?? 0,
		).fill(1);
		const plan = db
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all(...placeholders) as Array<{ detail: string }>;
		assert.ok(
			plan.every((step) => !/^SCAN session_entries/.test(step.detail)),
			`${query} scans the table: ${plan.map((step) => step.detail).join("; ")}`,
		);
	}
	db.close();
}

console.log("session-repo.test.ts: all assertions passed");
