import "../test/mocked-core-store";
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import type { DoSqlRunner } from "./brain-bridge-do";
import { type RepoCommitParkInput, RepoCommitStore } from "./repo-commit-store";
import type { RuntimeRepositoryHost } from "./runtime-repository";
import { runtimeRepositoryCommits } from "./runtime-repository-commits";

const changesJson = JSON.stringify({
	changes: [
		{ path: "src/index.ts", content: "export const x = 1;" },
		{ path: "src/old.ts", content: null },
	],
});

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
	function park(id: string, options: Partial<RepoCommitParkInput> = {}) {
		return store.park({
			id,
			owner: "acme",
			repo: "app",
			baseRef: "a".repeat(40),
			branch: "feat/work",
			message: "Add feature",
			changesJson,
			openPr: false,
			riskTier: "low",
			...options,
		});
	}
	return { runner, store, park };
}

// A reopened store can load the request by approval and claim it only once.
{
	const { runner, store, park } = fixture();
	park("requested", { openPr: true, prBase: "main", riskTier: "high" });
	store.updateApprovalId("requested", "approval-requested");
	park("unrelated", { approvalRequestId: "approval-unrelated" });

	const reopened = new RepoCommitStore(runner);
	assert.equal(reopened.listParked(1).length, 1);
	const row = reopened.getByApprovalRequestId("approval-requested");
	assert.ok(row);
	assert.deepEqual(
		{
			id: row.id,
			changesJson: row.changesJson,
			prBase: row.prBase,
			riskTier: row.riskTier,
		},
		{ id: "requested", changesJson, prBase: "main", riskTier: "high" },
	);
	assert.ok(row.openPr, "the saved request still asks to open a PR");
	assert.equal(reopened.getByApprovalRequestId("unknown-approval"), null);
	assert.equal(reopened.claimForExecution(row.id)?.status, "committing");
	assert.equal(
		store.claimForExecution(row.id),
		null,
		"another claim must not execute the same commit",
	);
	assert.deepEqual(
		reopened.listParked().map((parked) => parked.id),
		["unrelated"],
	);
}

// An unclaimed row cannot get a receipt, and retries cannot overwrite one.
{
	const { store, park } = fixture();
	const parked = park("commit");
	store.markCommitted(parked.id, { commitSha: "unclaimed-sha" });
	assert.deepEqual(store.get(parked.id), parked);

	store.claimForExecution(parked.id);
	const prUrl = "https://github.com/acme/app/pull/7";
	store.markCommitted(parked.id, { commitSha: "published-sha", prUrl });
	const receipt = store.get(parked.id);
	assert.ok(receipt);
	assert.deepEqual(
		{
			status: receipt.status,
			commitSha: receipt.commitSha,
			prUrl: receipt.prUrl,
		},
		{ status: "committed", commitSha: "published-sha", prUrl },
	);

	store.markCommitted(parked.id, { commitSha: "retry-sha" });
	assert.deepEqual(
		store.get(parked.id),
		receipt,
		"a retry cannot replace the receipt",
	);
	store.markError(parked.id, "late error");
	assert.deepEqual(
		store.get(parked.id),
		receipt,
		"a late error cannot replace the receipt",
	);
	store.markAbandoned(parked.id);
	assert.deepEqual(
		store.get(parked.id),
		receipt,
		"a late rejection cannot replace the receipt",
	);
}

// A failed publish has no SHA; a failed PR still has a published commit.
{
	const { store, park } = fixture();
	park("publish-failed");
	store.claimForExecution("publish-failed");
	store.markError("publish-failed", "GitHub authentication failed");
	const failed = store.get("publish-failed");
	assert.ok(failed);
	assert.deepEqual(
		{ status: failed.status, error: failed.error, commitSha: failed.commitSha },
		{ status: "error", error: "GitHub authentication failed", commitSha: null },
	);

	park("pr-failed");
	store.claimForExecution("pr-failed");
	store.markCommitted("pr-failed", {
		commitSha: "published-sha",
		error: "pr_open_failed",
	});
	const published = store.get("pr-failed");
	assert.ok(published);
	assert.deepEqual(
		{
			status: published.status,
			commitSha: published.commitSha,
			prUrl: published.prUrl,
			error: published.error,
		},
		{
			status: "committed",
			commitSha: "published-sha",
			prUrl: null,
			error: "pr_open_failed",
		},
	);

	park("rejected");
	store.markAbandoned("rejected");
	assert.equal(store.get("rejected")?.status, "abandoned");
	assert.deepEqual(store.listParked(), []);
}

const minute = 60_000;

// A potentially published commit must go to manual review, never back to the queue.
{
	const { runner, store, park } = fixture();
	park("interrupted");
	store.claimForExecution("interrupted");
	park("in-flight");
	store.claimForExecution("in-flight");
	park("awaiting-approval");
	runner.sql`
		UPDATE repo_commit_executions
		SET updatedAt = ${Date.now() - 60 * minute}
		WHERE id IN ('interrupted', 'awaiting-approval')
	`;

	assert.deepEqual(
		store.failStuckCommitting(30 * minute).map((row) => row.id),
		["interrupted"],
	);
	const interrupted = store.get("interrupted");
	assert.equal(interrupted?.status, "error");
	assert.match(interrupted.error ?? "", /manual review required/);
	assert.equal(store.get("in-flight")?.status, "committing");
	assert.equal(store.get("awaiting-approval")?.status, "parked");
}

// Only old requests stranded before approval linkage can be swept.
{
	const { runner, store, park } = fixture();
	park("unlinked");
	park("awaiting-approval", { approvalRequestId: "approval-pending" });
	park("in-flight");
	store.claimForExecution("in-flight");
	runner.sql`
		UPDATE repo_commit_executions
		SET createdAt = ${Date.now() - 20 * minute}
	`;
	park("new-request");

	assert.deepEqual(
		store.failStuckParked(10 * minute).map((row) => row.id),
		["unlinked"],
	);
	const unlinked = store.get("unlinked");
	assert.equal(unlinked?.status, "error");
	assert.match(unlinked.error ?? "", /never linked an approval/);
	assert.equal(store.get("awaiting-approval")?.status, "parked");
	assert.equal(store.get("in-flight")?.status, "committing");
	assert.equal(store.get("new-request")?.status, "parked");
}

// An unavailable approval lookup keeps the request parked and logs a redacted warning.
{
	const { runner, store, park } = fixture();
	const approvalRequestId = "approval-requested";
	const parked = park("awaiting-approval", { approvalRequestId });
	const privateError = "private details from the D1 approval lookup";
	const warnings: unknown[][] = [];
	const host = {
		state: { tediId: "tedi-1" },
		getSqlRunner: () => runner,
		env: {
			DB: {
				prepare() {
					throw new Error(privateError);
				},
			},
		},
	} as unknown as RuntimeRepositoryHost;

	const warn = console.warn;
	try {
		console.warn = (...args) => warnings.push(args);
		await runtimeRepositoryCommits.drainPendingRepoCommits.call(host);
	} finally {
		console.warn = warn;
	}

	assert.deepEqual(store.get(parked.id), parked);
	const warning = warnings.find(
		([message]) => message === "[repo_commit_drain] approval read failed",
	);
	assert.ok(warning, "operators can see that approval polling failed");
	assert.partialDeepStrictEqual(warning[1], { approvalRequestId });
	assert.ok(
		!inspect(warnings, { depth: null }).includes(privateError),
		"warnings must not leak the raw D1 error",
	);
}
