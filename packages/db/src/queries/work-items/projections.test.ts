import type { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { gitCommitAliases } from "../../schema/git-commit-aliases";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { listOrgWorkAttempts, listOrgWorkRecovery } from "./projections";

const openedAt = "2026-08-20T10:00:00Z";
const startedAt = "2026-08-20T12:00:00Z";
const recoveryScope = { orgId: "org-a", observedAt: "2026-08-20T14:00:00Z" };

function fixture(onPrepare?: (query: string) => void) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Seed historical attempts without creating an admission record for each.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	return {
		sqlite,
		db: createDbQueryClient(createD1Facade(sqlite, { onPrepare })),
	};
}

function seedItem(sqlite: DatabaseSync, id: string, orgId = "org-a") {
	sqlite
		.prepare(
			`INSERT INTO work_items
			(id,org_id,title,disposition,work_kind,risk_level,required_capabilities,
			required_authorities,priority_level,accountable_owner_type,
			accountable_owner_id,created_at,admission_spec_revision)
			VALUES (?,?,?,'accepted','coding','medium','[]','[]','high','team','platform',?,'test-revision')`,
		)
		.run(id, orgId, `Item ${id}`, openedAt);
}

function seedAttempt(
	sqlite: DatabaseSync,
	params: {
		id: string;
		itemId: string;
		orgId?: string;
		startedAt?: string;
		state?: "finished" | "running" | "expired" | "failed";
		expiresAt?: string;
		attemptNumber?: number;
		settlement?: Record<string, unknown>;
	},
) {
	const at = params.startedAt ?? startedAt;
	const state = params.state ?? "finished";
	const outcome =
		state === "running" ? null : state === "finished" ? "succeeded" : state;
	sqlite
		.prepare(
			`INSERT INTO work_attempts
			(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,runtime_state,outcome,
			attempt_number,started_at,heartbeat_at,expires_at,finished_at,metadata)
			VALUES (?,?,?,'external_agent','agent','agent-session',?,?,?,?,?,?,?,?)`,
		)
		.run(
			params.id,
			params.itemId,
			params.orgId ?? "org-a",
			state,
			outcome,
			params.attemptNumber ?? 1,
			at,
			at,
			params.expiresAt ?? null,
			state === "running" ? null : at,
			JSON.stringify({ settlement: params.settlement }),
		);
}

it("resolves 100 distinct commit SHAs in one alias query without rewriting stored proof", async () => {
	let aliasReads = 0;
	const { sqlite, db } = fixture((query) => {
		if (query.includes('"git_commit_aliases"')) aliasReads++;
	});
	seedItem(sqlite, "item");
	const repository = "example/product";
	const evidenceUri = "artifact://test/proof";
	const aliasFor = (number: number) => {
		const suffix = number.toString(16).padStart(39, "0");
		return { oldSha: `a${suffix}`, newSha: `b${suffix}`, repository };
	};
	const expected = new Map<string, Record<string, unknown>>();
	for (let i = 0; i < 50; i++) {
		const first = aliasFor(2 * i);
		const second = aliasFor(2 * i + 1);
		await db.insert(gitCommitAliases).values([first, second]);
		const id = `attempt-${i}`;
		const proof = (firstSha: string, secondSha: string) =>
			i === 0
				? {
						mode: "local_branch",
						branch: "example",
						evidenceId: "00000000-0000-4000-8000-000000000001",
						evidenceUri,
						baseCommit: firstSha,
						commitSha: secondSha,
						commitShas: [firstSha, secondSha],
					}
				: {
						mode: "repository_commit",
						repository,
						evidenceUri,
						runId: 1,
						runAttempt: 1,
						commitSha: firstSha,
						runCommitSha: secondSha,
					};
		seedAttempt(sqlite, {
			id,
			itemId: "item",
			attemptNumber: i + 1,
			settlement: proof(first.oldSha, second.oldSha),
		});
		expected.set(id, { settlement: proof(first.newSha, second.newSha) });
	}
	const storedProof = sqlite.prepare(
		"SELECT id, metadata FROM work_attempts ORDER BY id",
	);
	const before = storedProof.all();
	const readsBefore = aliasReads;

	const page = await listOrgWorkAttempts(db, { orgId: "org-a", limit: 50 });
	expect(
		new Map(page.data.map(({ attempt }) => [attempt.id, attempt.metadata])),
	).toEqual(expected);
	expect(aliasReads - readsBefore).toBe(1);
	expect(storedProof.all()).toEqual(before);
});

it("pages attempts with tied timestamps without crossing organizations", async () => {
	const { sqlite, db } = fixture();
	seedItem(sqlite, "item-a");
	seedItem(sqlite, "item-b");
	seedItem(sqlite, "item-other", "org-b");
	seedAttempt(sqlite, { id: "attempt-b", itemId: "item-b" });
	seedAttempt(sqlite, { id: "attempt-a", itemId: "item-a" });
	seedAttempt(sqlite, {
		id: "attempt-other",
		itemId: "item-other",
		orgId: "org-b",
		startedAt: "2026-08-20T13:00:00Z",
	});

	const slice = { orgId: "org-a", limit: 1 };
	const first = await listOrgWorkAttempts(db, slice);
	expect(first).toMatchObject({
		data: [{ attempt: { id: "attempt-b" } }],
		hasMore: true,
	});
	const second = await listOrgWorkAttempts(db, {
		...slice,
		cursor: first.nextCursor!,
	});
	expect(second).toMatchObject({
		data: [{ attempt: { id: "attempt-a" } }],
		nextCursor: null,
	});
});

it("reports expired attempts and elapsed leases but excludes healthy work", async () => {
	const { sqlite, db } = fixture();
	for (const id of [
		"expired",
		"lease-elapsed",
		"running",
		"recovered",
		"failed",
	]) {
		seedItem(sqlite, id);
	}
	seedAttempt(sqlite, { id: "expired-1", itemId: "expired", state: "expired" });
	seedAttempt(sqlite, {
		id: "lease-elapsed-1",
		itemId: "lease-elapsed",
		state: "running",
		expiresAt: recoveryScope.observedAt,
	});
	seedAttempt(sqlite, {
		id: "running-1",
		itemId: "running",
		state: "running",
		expiresAt: "2026-08-20T15:00:00Z",
	});
	seedAttempt(sqlite, {
		id: "recovered-1",
		itemId: "recovered",
		state: "failed",
	});
	// The newer attempt number wins even when its start timestamp sorts earlier.
	seedAttempt(sqlite, {
		id: "recovered-2",
		itemId: "recovered",
		startedAt: "2026-08-20T11:00:00Z",
		attemptNumber: 2,
	});
	seedAttempt(sqlite, { id: "failed-1", itemId: "failed", state: "failed" });

	const page = await listOrgWorkRecovery(db, recoveryScope);
	expect(page.data).toMatchObject([
		{ id: "lease-elapsed", signals: ["attempt_lease_elapsed"] },
		{
			id: "failed",
			latestAttemptId: "failed-1",
			signals: ["latest_attempt_failed"],
		},
		{ id: "expired", signals: ["latest_attempt_expired"] },
	]);
	const failed = await listOrgWorkRecovery(db, {
		...recoveryScope,
		signal: "latest_attempt_failed",
	});
	expect(failed.data.map((row) => row.id)).toEqual(["failed"]);
});

it("reports reasoned runner holds but excludes routine waits and stale reasons", async () => {
	const { sqlite, db } = fixture();
	for (const id of ["runner-held", "unplanned", "ready"]) seedItem(sqlite, id);
	const plan = sqlite.prepare(
		"UPDATE work_items SET dispatch_state=?, metadata=? WHERE id=?",
	);
	const reason = "Three runs failed.";
	plan.run("held", JSON.stringify({ laneDispatch: { reason } }), "runner-held");
	plan.run("held", "{}", "unplanned");
	plan.run(
		"ready",
		JSON.stringify({ laneDispatch: { reason: "stale" } }),
		"ready",
	);

	const page = await listOrgWorkRecovery(db, recoveryScope);
	expect(page.data).toMatchObject([
		{
			id: "runner-held",
			signals: ["dispatch_held"],
			dispatchHoldReason: reason,
		},
	]);
});
