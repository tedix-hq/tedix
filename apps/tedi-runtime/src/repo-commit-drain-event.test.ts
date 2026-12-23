import assert from "node:assert/strict";
import {
	buildRepoCommitDrainedEvent,
	repoCommitChangeSummaryFromRow,
} from "./repo-commit-drain-event";
import type { RepoCommitRow } from "./repo-commit-store";

function row(overrides: Partial<RepoCommitRow> = {}): RepoCommitRow {
	return {
		id: "ledger-1",
		approvalRequestId: "approval-1",
		owner: "tedix-hq",
		repo: "tedix",
		baseRef: "main",
		branch: "pi/proof",
		message: "docs: proof",
		changesJson: JSON.stringify({
			changes: [
				{ path: "docs/a.md", content: "hello" },
				{ path: "docs/utf8.md", content: "€😀" },
				{ path: "docs/remove.md", content: null },
			],
		}),
		openPr: 0,
		prBase: null,
		riskTier: "high",
		status: "committed",
		commitSha: "abc123",
		prUrl: null,
		error: null,
		claimToken: null,
		createdAt: 1,
		updatedAt: 2,
		...overrides,
	};
}

assert.deepEqual(repoCommitChangeSummaryFromRow(row()), {
	addedOrModified: ["docs/a.md", "docs/utf8.md"],
	deleted: ["docs/remove.md"],
	fileCount: 3,
	totalBytes: 12,
});

for (const changesJson of [
	'{"changes":',
	JSON.stringify({ changes: { path: "docs/leak.md" } }),
]) {
	assert.deepEqual(repoCommitChangeSummaryFromRow(row({ changesJson })), {
		addedOrModified: [],
		deleted: [],
		fileCount: 0,
		totalBytes: 0,
	});
}

{
	const args = {
		conversationId: "cto:agent:main:main",
		createdAt: "2026-06-28T00:00:00.000Z",
		drainedAt: "2026-06-28T00:00:01.000Z",
		row: row() as RepoCommitRow & { commitSha: string },
		runId: "tedi-1:repo:repo_commit_ledger-1",
		tediId: "tedi-1",
	};
	const first = buildRepoCommitDrainedEvent(args);
	const repeated = buildRepoCommitDrainedEvent({
		...args,
		createdAt: "2026-06-28T00:05:00.000Z",
		drainedAt: "2026-06-28T00:05:01.000Z",
	});
	assert.equal(
		first.id,
		"tedi-1:repo:repo_commit_ledger-1:repo-commit-drained:abc123",
	);
	assert.equal(
		repeated.id,
		first.id,
		"repeated drains must upsert one durable evidence row",
	);
	assert.equal(
		JSON.stringify(first).includes("hello"),
		false,
		"drained evidence must not carry file contents",
	);
}
