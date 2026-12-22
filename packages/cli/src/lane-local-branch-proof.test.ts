import { afterEach, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	LaneLocalBranchProofReadError,
	LocalBranchArtifactSchema,
	localBranchProof,
} from "./lane-local-branch-proof";

const workItemId = "22222222-2222-4222-8222-222222222222";
const attemptId = "fictional-attempt";
const session = "codex:fictional-session";
const evidenceId = "55555555-5555-4555-8555-555555555555";
const branch = "prepare/fictional-gap3";
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function checkout() {
	const repo = mkdtempSync(join(tmpdir(), "lane-local-branch-"));
	dirs.push(repo);
	const git = (...args: string[]) => {
		const result = spawnSync(
			"git",
			[
				"-C",
				repo,
				"-c",
				"user.name=Fictional",
				"-c",
				"user.email=fictional@example.com",
				"-c",
				"commit.gpgsign=false",
				...args,
			],
			{ encoding: "utf8" },
		);
		if (result.status !== 0) throw new Error(result.stderr);
		return result.stdout.trim();
	};
	const commit = (file: string, message: string) => {
		writeFileSync(join(repo, file), message);
		git("add", file);
		git("commit", "-m", message);
		return git("rev-parse", "HEAD");
	};
	git("init", "-b", "main");
	const base = commit("base.txt", "base");
	git("checkout", "-b", branch);
	return { repo, git, commit, base };
}
const trailers = `\n\nWork-Item: ${workItemId}\nAgent-Session: ${session}`;

it.each([
	"provenOnSecondPage",
	"otherWork",
	"foreignCommit",
	"otherAttempt",
	"ledgerTruncated",
])("checks local branch delivery: %s", async (scenario) => {
	const { repo, commit, base } = checkout();
	if (scenario === "foreignCommit") commit("foreign.txt", "unattributed");
	const tip = commit(
		"change.txt",
		scenario === "otherWork"
			? `change\n\nWork-Item: 33333333-3333-4333-8333-333333333333\nAgent-Session: ${session}`
			: `change${trailers}`,
	);
	const verified: string[] = [];
	const nextCursor = { at: "2026-01-01T00:00:00.000Z", id: evidenceId };
	const result = localBranchProof(
		{ branch, baseCommit: base },
		{
			repo,
			workItemId,
			attemptId,
			commitSha: tip,
			verifySession: async (commitSession, sha, committedAt) => {
				expect(commitSession).toBe(session);
				expect(Number.isFinite(committedAt)).toBe(true);
				verified.push(sha);
				return true;
			},
			call: async (args) => {
				if (scenario === "provenOnSecondPage") {
					expect(args.slice(0, 3)).toEqual(["work", "evidence", workItemId]);
					const cursorIndex = args.indexOf("--cursor");
					if (cursorIndex === -1) return { data: [], nextCursor };
					expect(JSON.parse(args[cursorIndex + 1]!)).toEqual(nextCursor);
				}
				return {
					data:
						scenario === "ledgerTruncated"
							? []
							: [
									{
										id: evidenceId,
										attemptId:
											scenario === "otherAttempt" ? "other-attempt" : attemptId,
										kind: "test_report",
										uri: "artifact://fictional-test-report",
										disposition: "pending",
									},
								],
					nextCursor: scenario === "ledgerTruncated" ? "next-page" : null,
				};
			},
		},
	);
	if (scenario === "ledgerTruncated") {
		await expect(result).rejects.toBeInstanceOf(LaneLocalBranchProofReadError);
		return;
	}
	const proof = await result;
	if (scenario === "provenOnSecondPage") {
		expect(proof).toEqual({
			branch,
			baseCommit: base,
			commitSha: tip,
			commitShas: [tip],
			evidenceId,
			evidenceUri: "artifact://fictional-test-report",
		});
		expect(verified).toEqual([tip]);
	} else {
		expect(proof).toEqual({ reason: expect.any(String) });
	}
});

it.each(["git failure", "invalid date"])(
	"reports an unreadable commit: %s",
	async (scenario) => {
		const { repo, git, commit, base } = checkout();
		const tip = commit("change.txt", `change${trailers}`);
		const proof = await localBranchProof(
			{ branch, baseCommit: base },
			{
				repo,
				workItemId,
				attemptId,
				commitSha: tip,
				verifySession: async () => {
					throw new Error(
						"unreadable commits should not be checked for custody",
					);
				},
				call: async () => {
					throw new Error(
						"unreadable commits should not reach the evidence ledger",
					);
				},
			},
			(args) => {
				if (args[0] !== "show") return git(...args);
				if (scenario === "git failure") throw new Error("git show failed");
				return `not a date\n${trailers.trimStart()}`;
			},
		);
		expect(proof).toEqual({
			reason: expect.stringContaining(tip.slice(0, 12)),
		});
	},
);

it.each(["../main", "-x"])("refuses branch name %p", (name) => {
	expect(
		LocalBranchArtifactSchema.safeParse({
			branch: name,
			baseCommit: "a".repeat(40),
		}).success,
	).toBe(false);
});
