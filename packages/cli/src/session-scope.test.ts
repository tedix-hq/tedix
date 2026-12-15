import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginFileLock } from "./local-file-lock";
import {
	recordSessionScope,
	recordSessionScopeAsync,
	readSessionScopes,
	scopeFromWorkResult,
} from "./session-scope";

const session = "11111111-1111-4111-8111-111111111111";

test("Code Mode Work results correlate only this session's live Attempt", () => {
	const value = {
		workItem: {
			id: "22222222-2222-4222-8222-222222222222",
			projectId: "33333333-3333-4333-8333-333333333333",
		},
		attempt: {
			runtimeState: "running",
			externalSessionKey: `codex:${session}`,
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		},
	};
	expect(scopeFromWorkResult(value, session)).toMatchObject({
		workItemId: value.workItem.id,
	});
	expect(
		scopeFromWorkResult(value, "44444444-4444-4444-8444-444444444444")
			.workItemId,
	).toBeUndefined();
	expect(
		scopeFromWorkResult(
			{ ...value, attempt: { ...value.attempt, runtimeState: "settled" } },
			session,
		).heldUntil,
	).toBe(0);
});

test("heartbeat-only Code results renew scope and settlement cannot clear another held Work", () => {
	const configDir = mkdtempSync(join(tmpdir(), "scope-heartbeat-"));
	const env = { CODEX_THREAD_ID: session };
	const workItemId = "22222222-2222-4222-8222-222222222222";
	const projectId = "33333333-3333-4333-8333-333333333333";
	try {
		recordSessionScope(
			{
				workspace: "fixture",
				projectId,
				workItemId,
				heldUntil: Date.now() - 1,
			},
			env,
			{ configDir },
		);
		const attempt = {
			workItemId,
			externalSessionKey: `codex:${session}`,
			runtimeState: "running",
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		};
		recordSessionScope(
			{ workspace: "fixture", ...scopeFromWorkResult(attempt, session) },
			env,
			{ configDir },
		);
		expect(readSessionScopes(session, { configDir })[0]).toMatchObject({
			projectId,
			workItemId,
			heldUntil: Date.parse(attempt.expiresAt),
		});
		recordSessionScope(
			{
				workspace: "fixture",
				workItemId: "44444444-4444-4444-8444-444444444444",
				heldUntil: 0,
			},
			env,
			{ configDir },
		);
		expect(readSessionScopes(session, { configDir })[0]?.heldUntil).toBe(
			Date.parse(attempt.expiresAt),
		);
		recordSessionScope(
			{
				workspace: "fixture",
				...scopeFromWorkResult(
					{ ...attempt, runtimeState: "settled" },
					session,
				),
			},
			env,
			{ configDir },
		);
		expect(readSessionScopes(session, { configDir })[0]?.heldUntil).toBe(0);
	} finally {
		rmSync(configDir, { recursive: true, force: true });
	}
});

test("recording leaves no lock folder and prunes expired scopes and idle locks", () => {
	const configDir = mkdtempSync(join(tmpdir(), "scope-prune-"));
	const dir = join(configDir, "session-scopes");
	const env = { CODEX_THREAD_ID: session };
	try {
		mkdirSync(dir, { recursive: true });
		const old = new Date(Date.now() - 3 * 60 * 60_000);
		const staleScope = join(dir, "a.json");
		const staleLock = join(dir, "a.json.lock");
		const heldLock = join(dir, "b.json.lock");
		writeFileSync(staleScope, "[]");
		mkdirSync(staleLock);
		mkdirSync(heldLock);
		const held = beginFileLock(heldLock);
		for (const path of [staleScope, staleLock, heldLock])
			utimesSync(path, old, old);

		recordSessionScope({ workspace: "fixture" }, env, { configDir });

		expect(readSessionScopes(session, { configDir })).toHaveLength(1);
		const names = readdirSync(dir).sort();
		expect(names).toHaveLength(2);
		expect(names).toContain("b.json.lock");
		expect(names.some((name) => /^[0-9a-f]{64}\.json$/.test(name))).toBe(true);
		held.release();
	} finally {
		rmSync(configDir, { recursive: true, force: true });
	}
});

test("background scope writes serialize without losing a row", async () => {
	const configDir = mkdtempSync(join(tmpdir(), "scope-async-"));
	const env = { TEDIX_AGENT_SESSION: `t3:${session}` };
	const heldUntil = Date.now() + 60_000;
	try {
		await Promise.all(
			["alpha", "beta", "gamma"].map((workspace) =>
				recordSessionScopeAsync(
					{
						workspace,
						workItemId: "22222222-2222-4222-8222-222222222222",
						heldUntil,
					},
					env,
					{ configDir },
				),
			),
		);
		const rows = readSessionScopes(session, { configDir });
		expect(rows.map((row) => row.workspace).sort()).toEqual([
			"alpha",
			"beta",
			"gamma",
		]);
		expect(rows.every((row) => row.heldUntil === heldUntil)).toBe(true);
	} finally {
		rmSync(configDir, { recursive: true, force: true });
	}
});

test("a queued heartbeat scope write cannot restore a settled lease", async () => {
	const configDir = mkdtempSync(join(tmpdir(), "scope-async-settled-"));
	const env = { TEDIX_AGENT_SESSION: `t3:${session}` };
	const scope = {
		workspace: "fixture",
		workItemId: "22222222-2222-4222-8222-222222222222",
	};
	try {
		const renewal = recordSessionScopeAsync(
			{ ...scope, heldUntil: Date.now() + 60_000 },
			env,
			{ configDir },
		);
		recordSessionScope({ ...scope, heldUntil: 0 }, env, { configDir });
		await renewal;
		expect(readSessionScopes(session, { configDir })[0]?.heldUntil).toBe(0);
	} finally {
		rmSync(configDir, { recursive: true, force: true });
	}
});
