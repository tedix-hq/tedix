import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import type { DoSqlRunner } from "./brain-bridge-do";
import {
	type DrainRepoCommitsOptions,
	drainRepoCommits,
} from "./repo-commit-drain";
import { RepoCommitStore } from "./repo-commit-store";

function fixture() {
	const db = new Database(":memory:");
	const runner: DoSqlRunner = {
		sql<T>(
			strings: TemplateStringsArray,
			...values: (string | number | boolean | null)[]
		): T[] {
			return db.query(strings.join("?")).all(...values) as T[];
		},
	};
	const store = new RepoCommitStore(runner);
	return {
		db,
		store,
		park(id: string, approvalRequestId: string | null = `approval-${id}`) {
			store.park({
				id,
				approvalRequestId,
				owner: "acme",
				repo: "app",
				baseRef: "a".repeat(40),
				branch: "feat/work",
				message: "Add feature",
				changesJson: JSON.stringify({
					changes: [{ path: "src/foo.ts", content: "x" }],
				}),
				openPr: false,
				riskTier: "low",
			});
		},
		drain(options: Omit<DrainRepoCommitsOptions, "store" | "tediId">) {
			return drainRepoCommits({ store, tediId: "tedi-1", ...options });
		},
	};
}

// A failed approval lookup leaves that row queued without blocking an approved
// commit. Pending and unlinked rows stay queued, and overflow is not polled.
{
	const { db, store, park, drain } = fixture();
	park("unavailable");
	park("ready");
	park("pending");
	park("unlinked", null);
	park("overflow");
	db.run(
		"UPDATE repo_commit_executions SET createdAt = createdAt + 1 WHERE id = 'overflow'",
	);

	const polled: string[] = [];
	const executed: string[] = [];
	await drain({
		maxRows: 4,
		getStatus: async ({ approvalRequestId }) => {
			polled.push(approvalRequestId);
			if (approvalRequestId === "approval-unavailable") {
				throw new Error("approval service unavailable");
			}
			return {
				status: approvalRequestId === "approval-ready" ? "approved" : "pending",
			};
		},
		executeRow: async ({ id }) => {
			executed.push(id);
			return { ok: true, commitSha: "published-sha" };
		},
	});

	assert.deepEqual(polled.sort(), [
		"approval-pending",
		"approval-ready",
		"approval-unavailable",
	]);
	assert.deepEqual(executed, ["ready"]);
	assert.equal(store.get("ready")?.commitSha, "published-sha");
	assert.deepEqual(
		store
			.listParked()
			.map(({ id }) => id)
			.sort(),
		["overflow", "pending", "unavailable", "unlinked"],
	);
}

// Another drain can claim the row while its approval lookup is in flight.
{
	const { store, park, drain } = fixture();
	park("competing");
	let executions = 0;
	await drain({
		getStatus: async () => {
			store.claimForExecution("competing");
			return { status: "approved" };
		},
		executeRow: async () => {
			executions += 1;
			return { ok: true, commitSha: "duplicate-sha" };
		},
	});

	assert.equal(executions, 0, "a losing claim cannot publish");
	assert.equal(store.get("competing")?.status, "committing");
}

// A failed publish is terminal, but a failed PR must retain the published SHA.
// Denied approvals are abandoned without publishing.
{
	const { store, park, drain } = fixture();
	park("publish-failed", "approved");
	park("pr-failed", "approved");
	for (const status of ["rejected", "cancelled", "expired"])
		park(status, status);

	const executed: string[] = [];
	await drain({
		maxRows: 10,
		getStatus: async ({ approvalRequestId }) => ({ status: approvalRequestId }),
		executeRow: async ({ id }) => {
			executed.push(id);
			return id === "pr-failed"
				? { ok: false, code: "pr_open_failed", commitSha: "published-sha" }
				: { ok: false, code: "repo_not_found" };
		},
	});

	assert.deepEqual(executed.sort(), ["pr-failed", "publish-failed"]);
	const failed = store.get("publish-failed");
	assert.equal(failed?.status, "error");
	assert.equal(failed.error, "repo_not_found");
	const published = store.get("pr-failed");
	assert.equal(published?.status, "committed");
	assert.equal(published.commitSha, "published-sha");
	assert.equal(published.error, "pr_open_failed");
	for (const status of ["rejected", "cancelled", "expired"]) {
		assert.equal(store.get(status)?.status, "abandoned", status);
	}
}

// Recovery clears orphaned requests before selecting the next batch and sends
// an interrupted publish to manual review rather than publishing it again.
{
	const { db, store, park, drain } = fixture();
	park("orphaned", null);
	park("interrupted");
	store.claimForExecution("interrupted");
	db.run("UPDATE repo_commit_executions SET createdAt = 0, updatedAt = 0");
	park("next");

	const executed: string[] = [];
	await drain({
		maxRows: 1,
		getStatus: async () => ({ status: "approved" }),
		executeRow: async ({ id }) => {
			executed.push(id);
			return { ok: true, commitSha: "next-sha" };
		},
	});

	assert.deepEqual(executed, ["next"]);
	assert.equal(store.get("orphaned")?.status, "error");
	assert.match(store.get("interrupted")?.error ?? "", /manual review required/);
}
