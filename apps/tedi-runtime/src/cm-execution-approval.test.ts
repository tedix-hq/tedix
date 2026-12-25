import "../test/mocked-core-store";
import { CODEMODE_EXECUTE_WRITE_KIND } from "@tedix/api-contract/schemas/codemode-execute-write";
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { tediDo } from "../test/tedi-do";
import { CmSessionGate, type CmSessionGateStorage } from "./cm-execution-gate";
import {
	CM_EXECUTION_RETENTION_MS,
	CM_RESULT_STORE_MAX_CHARS,
	CmExecutionStore,
	hashCode,
} from "./cm-execution-store";

function makeSqlRunner() {
	const db = new Database(":memory:");
	return {
		sql<T = Record<string, string | number | boolean | null>>(
			strings: TemplateStringsArray,
			...values: (string | number | boolean | null)[]
		): T[] {
			return db.query(strings.join("?")).all(...values) as T[];
		},
	};
}

function makeKvStore(): CmSessionGateStorage {
	const store = new Map<string, string>();
	return {
		async get(key) {
			return store.get(key) ?? null;
		},
		async put(key, value) {
			store.set(key, value);
		},
	};
}

// The ledger survives reopening and records both success and failure.
{
	const runner = makeSqlRunner();
	const store = new CmExecutionStore(runner);
	const reader = new CmExecutionStore(runner);
	const execution = { sessionId: "session", codeHash: "hash" };
	store.markAuthorizedPre({ ...execution, id: "ok" });
	store.markAuthorizedPre({ ...execution, id: "failed" });
	assert.partialDeepStrictEqual(reader.get("ok"), {
		status: "authorized_ran",
		resolved_by: "policy",
		resolved_at: null,
	});

	store.resolve({
		id: "ok",
		status: "authorized_ran",
		resolvedBy: "policy",
		result: { value: 42 },
	});
	store.resolve({
		id: "failed",
		status: "error",
		resolvedBy: "policy",
		error: "ReferenceError: x is not defined",
	});
	const resolved = reader.get("ok");
	assert.equal(resolved?.result, '{"value":42}');
	assert.equal(typeof resolved?.resolved_at, "number");
	assert.partialDeepStrictEqual(reader.get("failed"), {
		status: "error",
		error: "ReferenceError: x is not defined",
		result: null,
	});
}

// Oversized results, errors and abandonment reasons fit in the ledger.
{
	const store = new CmExecutionStore(makeSqlRunner());
	const execution = { sessionId: "session", codeHash: "hash" };
	const huge = "x".repeat(5 * 1024 * 1024);
	store.markAuthorizedPre({ ...execution, id: "large-result" });
	store.resolve({
		id: "large-result",
		status: "authorized_ran",
		resolvedBy: "policy",
		result: { huge },
	});
	const result = store.get("large-result")?.result;
	assert.ok(result && result.length <= CM_RESULT_STORE_MAX_CHARS);
	assert.partialDeepStrictEqual(JSON.parse(result), {
		truncated: true,
		originalChars: JSON.stringify({ huge }).length,
	});

	store.markAuthorizedPre({ ...execution, id: "large-error" });
	store.resolve({
		id: "large-error",
		status: "error",
		resolvedBy: "policy",
		error: huge,
	});
	store.park({ ...execution, id: "large-reason" });
	store.markAbandoned("large-reason", "🙂".repeat(4096));
	for (const [id, pattern] of [
		["large-error", /^x+ \[truncated\]$/],
		["large-reason", /^🙂+ \[truncated\]$/u],
	] as const) {
		const error = store.get(id)?.error;
		assert.ok(error, `${id} was stored`);
		assert.match(error, pattern);
		assert.ok(Buffer.byteLength(error) <= 4096);
	}
}

// Retention deletes stale audit rows without touching recent rows.
{
	const runner = makeSqlRunner();
	const store = new CmExecutionStore(runner);
	const execution = { sessionId: "session", codeHash: "hash" };
	store.park({ ...execution, id: "stale" });
	store.park({ ...execution, id: "recent" });
	const now = Date.now();
	runner.sql`
		UPDATE cm_executions SET created_at = ${now - CM_EXECUTION_RETENTION_MS - 1}
		WHERE id = 'stale'
	`;
	store.pruneExpired(now);
	assert.equal(store.get("stale"), null);
	assert.equal(store.get("recent")?.status, "parked");
}

// Session grants fail closed by default and are revoked independently.
{
	const gate = new CmSessionGate(makeKvStore());
	assert.equal(await gate.isSessionAuthorized("alpha"), false);
	await gate.authorizeSession("alpha", "operator");
	assert.equal(await gate.isSessionAuthorized("alpha"), true);
	assert.equal(await gate.isSessionAuthorized("beta"), false);
	assert.equal(await gate.isSessionAuthorized(""), false);

	await gate.authorizeSession("beta", "operator");
	await gate.revokeSession("alpha");
	assert.equal(await gate.isSessionAuthorized("alpha"), false);
	assert.equal(await gate.isSessionAuthorized("beta"), true);
}

// Legacy and malformed grants cannot authorize a session indefinitely.
{
	const storage = makeKvStore();
	await storage.put(
		"cm_session_allowlist",
		JSON.stringify(["string-session", { sessionKey: "no-expiry-session" }]),
	);
	const gate = new CmSessionGate(storage);
	assert.equal(await gate.isSessionAuthorized("string-session"), false);
	assert.equal(await gate.isSessionAuthorized("no-expiry-session"), false);
}

// Both grant types honor requested lifetimes and cap oversized ones.
{
	const start = 5_000_000;
	let now = start;
	const gate = new CmSessionGate(makeKvStore(), () => now);
	const replay = {
		codeHash: "hash",
		sourceExecutionId: "parked",
		authorizedBy: "operator",
	};
	await gate.authorizeSession("short", "operator", 1000);
	await gate.authorizeSession("capped", "operator", 1e15);
	await gate.authorizeReplay({ ...replay, sessionKey: "short", ttlMs: 1000 });
	await gate.authorizeReplay({ ...replay, sessionKey: "capped", ttlMs: 1e15 });
	await gate.authorizeReplay({
		...replay,
		sessionKey: "before-cap",
		ttlMs: 1e15,
	});

	now += 999;
	assert.equal(await gate.isSessionAuthorized("short"), true);
	now += 1;
	assert.equal(await gate.isSessionAuthorized("short"), false);
	assert.equal(await gate.consumeReplayGrant("short", replay.codeHash), null);

	now = start + 60 * 60 * 1000 - 1;
	assert.equal(
		(await gate.consumeReplayGrant("before-cap", replay.codeHash))
			?.sourceExecutionId,
		"parked",
	);
	now += 1;
	assert.equal(await gate.consumeReplayGrant("capped", replay.codeHash), null);

	now = start + 24 * 60 * 60 * 1000 - 1;
	assert.equal(await gate.isSessionAuthorized("capped"), true);
	now += 1;
	assert.equal(await gate.isSessionAuthorized("capped"), false);
}

// The real drain retries a failed grant write and binds approval to one replay.
{
	const runner = makeSqlRunner();
	const store = new CmExecutionStore(runner);
	const sessionKey = "session";
	const approvedCode = "async () => 42;";
	const codeHash = await hashCode(approvedCode);
	const execution = { id: "exec-bridge", sessionId: sessionKey, codeHash };
	store.park(execution);
	assert.partialDeepStrictEqual(store.get(execution.id), {
		status: "parked",
		risk_tier: "HIGH",
		resolved_by: null,
	});
	assert.deepEqual(store.listParked(), [], "unlinked rows cannot be drained");
	store.updateApprovalId(execution.id, "card-123");

	const storage = makeKvStore();
	const put = storage.put;
	storage.put = async () => {
		throw new Error("storage unavailable");
	};
	const approved = {
		status: "approved",
		tediId: "test-tedi",
		payload: JSON.stringify({ kind: CODEMODE_EXECUTE_WRITE_KIND }),
	};
	const cards = new Map([
		["card-123", approved],
		["other-tedi-card", { ...approved, tediId: "other-tedi" }],
		["other-kind-card", { ...approved, payload: '{"kind":"other"}' }],
		["expired-card", { ...approved, status: "expired" }],
	]);
	const agent = tediDo({
		state: { tediId: "test-tedi" },
		ctx: { storage },
		getSqlRunner: () => runner,
		env: {
			DB: {
				prepare: () => ({
					bind: (id: string) => ({
						all: async () => {
							const card = cards.get(id);
							return { results: card ? [card] : [], success: true, meta: {} };
						},
					}),
				}),
			},
		},
	});
	const warnings: unknown[] = [];
	const warn = console.warn;
	console.warn = (entry) => warnings.push(entry);
	try {
		await agent.drainPendingCodemodeExecutions();
	} finally {
		console.warn = warn;
	}
	assert.equal(store.get(execution.id)?.status, "parked");
	assert.partialDeepStrictEqual(warnings, [
		{
			event: "tedi.runtime.codemode_drain_failed",
			stage: "replay_authorization",
			executionId: execution.id,
			approvalRequestId: "card-123",
		},
	]);

	for (const id of ["other-tedi-card", "other-kind-card", "expired-card"]) {
		store.park({ ...execution, id, sessionId: id });
		store.updateApprovalId(id, id);
	}
	storage.put = put;
	await agent.drainPendingCodemodeExecutions();
	assert.partialDeepStrictEqual(store.get(execution.id), {
		status: "replay_authorized",
		resolved_by: "operator",
	});
	assert.partialDeepStrictEqual(store.get("expired-card"), {
		status: "abandoned",
		error: "card_expired",
	});
	assert.deepEqual(
		store
			.listParked()
			.map((row) => row.id)
			.sort(),
		["other-kind-card", "other-tedi-card"],
	);

	const gate = new CmSessionGate(storage);
	assert.equal(await gate.isSessionAuthorized(sessionKey), false);
	assert.equal(
		await gate.consumeReplayGrant("other-tedi-card", codeHash),
		null,
	);
	assert.equal(
		await gate.consumeReplayGrant("other-kind-card", codeHash),
		null,
	);
	assert.equal(await gate.consumeReplayGrant("expired-card", codeHash), null);
	assert.equal(await gate.consumeReplayGrant("other-session", codeHash), null);
	assert.equal(
		await gate.consumeReplayGrant(
			sessionKey,
			await hashCode("async () => 43;"),
		),
		null,
	);
	const replayHash = await hashCode(approvedCode);
	assert.deepEqual(await gate.consumeReplayGrant(sessionKey, replayHash), {
		sourceExecutionId: execution.id,
		authorizedBy: "operator",
	});
	await agent.drainPendingCodemodeExecutions();
	assert.equal(await gate.consumeReplayGrant(sessionKey, replayHash), null);
}

// Newer approvals cannot starve the oldest linked cards under a backlog.
{
	const runner = makeSqlRunner();
	const store = new CmExecutionStore(runner);
	const ids = Array.from({ length: 12 }, (_, index) => `exec-${index}`);
	for (const [index, id] of ids.entries()) {
		store.park({ id, sessionId: "session", codeHash: id });
		store.updateApprovalId(id, `card-${id}`);
		runner.sql`
			UPDATE cm_executions SET created_at = ${1000 - index} WHERE id = ${id}
		`;
	}
	assert.deepEqual(
		store.listParked(10).map((row) => row.id),
		ids.toReversed().slice(0, 10),
	);
}
