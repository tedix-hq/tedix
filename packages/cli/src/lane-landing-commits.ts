import { isRecord } from "@tedix/api-contract/utils/is-record";
import { githubRepository } from "./lane-result";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unpushedLaneCommits } from "./lane-unpushed";
import {
	gitCommitExists,
	gitIsAncestor,
	gitOutput,
	LANE_MAIN_REF,
} from "./lane-git";
import { fetchOriginMain, proofMainHead } from "./lane-source-refresh";

/**
 * How a run lands its change, for the brief. On 15 Nov 2026 runs on two tasks
 * waited three times each on whole-workspace test suites that never finished,
 * and their finished commits never reached main.
 */
export function laneLandingBrief(repo: string): string {
	let push = "push your commits to origin main";
	let queueHelp = "";
	try {
		const scripts: unknown = JSON.parse(
			readFileSync(join(repo, "package.json"), "utf8"),
		).scripts;
		if (isRecord(scripts) && typeof scripts.push === "string")
			push = `run \`${existsSync(join(repo, "bun.lock")) ? "bun" : "npm"} run push\`, which runs the pre-push checks and puts your commits on main`;
		if (existsSync(join(repo, "scripts/dev/push-ticket.ts")))
			queueHelp =
				" Use `bun run push --detach` when you cannot wait for the queue, and `bun run push --status <ticket-id>` to check its result. If the ticket is still pending, end with outcome=incomplete and name the ticket as waiting for landing; the dispatcher will keep the Attempt open.";
	} catch {}
	return `To land a change in this repository: run the type-check and the focused tests of what you changed, then ${push}.${queueHelp} Do not run a whole workspace's or the whole repository's test suite locally unless this task asks for it. Run the type-check, tests and push in the foreground; never end a turn while a background command or monitor you started is still running, because the run settles when your turn ends. The push can wait in a queue for tens of minutes: keep the turn open until it prints that it pushed or why it was refused, because your Attempt and its credential end with the turn and a push still queued then is refused at Work authorization. If your command times out, the push keeps its place in the queue; follow the log it named until it finishes. If the push is refused, do not wait and do not keep retrying: copy its one-sentence reason into a comment on this Work and end the turn. The dispatcher can send a follow-up for a push conflict. If your commits are not on origin/main, end with outcome=incomplete and that sentence as remaining. If the change is on main and only a later check is open, end with outcome=landed_unverified. If the work was already on origin/main before you started, change nothing and name those commits in existingCommits. If they're deployed (or no deploy is owed) and you verified the live outcome, declare the report in attemptEvidence as {"claimKey":"verification","kind":"test_report","uri":"<uri>"} and end with outcome=completed and existingCommits; otherwise end with outcome=landed_unverified, existingCommits and unverified. If the accepted result instead lands in another repository under the same GitHub owner, add repositoryProof with repository and commitSha. Include runId and workflowName if known. Settlement verifies that the commit is on the target's main and that a successful main run covers it or a later commit containing it; newer runs do not matter.\n`;
}

/**
 * The commit-trailer contract in every lane brief. The pre-push secret scan
 * refuses a commit whose Work-Item and Agent-Session are not together in its
 * last paragraph, or that names two Work Items, so lanes that committed with
 * one `-m` per trailer could never push their finished fix.
 */
export function laneCommitTrailers(itemId: string, session: string): string {
	return `End every commit message with one trailer paragraph, with no blank line inside it and exactly one Work-Item:\nWork-Item: ${itemId}\nAgent-Session: ${session}\nCo-Authored-By lines may follow in the same paragraph. Do not pass one -m per trailer (that separates them); write the message to a file and use git commit -F, or use git commit --trailer.\n`;
}

export class LaneCommitFetchError extends Error {}

async function readProofMain(repo: string): Promise<string> {
	try {
		return await proofMainHead(repo);
	} catch (error) {
		throw new LaneCommitFetchError(String(error));
	}
}

export async function landedLaneCommits(
	repo: string,
	base: string,
	finalMessage: string,
	attribution?: {
		workItemId: string;
		verifySession?: (
			session: string,
			commitSha: string,
			committedAt: number,
		) => Promise<boolean>;
	},
): Promise<string[]> {
	const candidates = new Set([
		...(finalMessage.match(/\b[0-9a-f]{40}\b/gi) ?? []).map((sha) =>
			sha.toLowerCase(),
		),
		...(await gitOutput(repo, ["rev-list", `${base}..HEAD`]))
			.split("\n")
			.filter(Boolean),
	]);
	if (!candidates.size) return [];
	const main = await readProofMain(repo);
	const landed: string[] = [];
	const historical: Array<{
		sha: string;
		session: string;
		committedAt: number;
	}> = [];
	for (const sha of candidates) {
		if (!(await gitCommitExists(repo, sha))) continue;
		if (!(await gitIsAncestor(repo, sha, main))) continue;
		if (!attribution) {
			if (!(await gitIsAncestor(repo, sha, base))) landed.push(sha);
			continue;
		}
		const [committed, ...trailers] = (
			await gitOutput(repo, [
				"show",
				"-s",
				"--format=%cI%n%(trailers:only,unfold)",
				sha,
			])
		).split("\n");
		const work = trailers.filter((line) => /^Work-Item:/i.test(line));
		// Rebasing adds upstream commits to base..HEAD, not to this Work.
		if (work.length !== 1 || work[0] !== `Work-Item: ${attribution.workItemId}`)
			continue;
		if (!(await gitIsAncestor(repo, sha, base))) {
			landed.push(sha);
			continue;
		}
		// Historical proof must retain its original Work and executor custody.
		if (!attribution.verifySession) continue;
		const sessions = trailers.filter((line) => /^Agent-Session:/i.test(line));
		if (sessions.length !== 1) continue;
		const session = sessions[0]!.slice("Agent-Session:".length).trim();
		const committedAt = Date.parse(committed!);
		if (session) historical.push({ sha, session, committedAt });
	}
	if (!attribution?.verifySession) return landed;
	// Finish reading the checkout before yielding to a remote custody check. A
	// timed-out caller may remove the checkout while that check is in flight.
	for (const candidate of historical)
		if (
			await attribution.verifySession(
				candidate.session,
				candidate.sha,
				candidate.committedAt,
			)
		)
			landed.push(candidate.sha);
	return landed;
}

/** A trailer proves something landed, not that this Attempt completed the outcome. */
export async function mainWorkCommits(
	repo: string,
	workItemId: string,
	base: string | undefined,
	{ fetch }: { fetch?: boolean } = {},
): Promise<string[]> {
	try {
		// Retention explicitly opts into refreshing (or reusing) the tracking
		// ref. Settlement needs its own fresh remote observation.
		if (fetch) await fetchOriginMain(repo, ["--no-tags"]);
		const main =
			fetch === undefined ? await proofMainHead(repo) : LANE_MAIN_REF;
		const candidates = (
			await gitOutput(repo, [
				"log",
				main,
				...(base ? [`^${base}`] : []),
				"--format=%H",
				"--fixed-strings",
				`--grep=Work-Item: ${workItemId}`,
			])
		)
			.split("\n")
			.filter(Boolean);
		const landed: string[] = [];
		for (const sha of candidates) {
			const trailers = (
				await gitOutput(repo, [
					"show",
					"-s",
					"--format=%(trailers:only,unfold)",
					sha,
				])
			)
				.split("\n")
				.filter((line) => /^Work-Item:/i.test(line));
			if (trailers.length === 1 && trailers[0] === `Work-Item: ${workItemId}`)
				landed.push(sha);
		}
		return landed;
	} catch (error) {
		throw new LaneCommitFetchError(String(error));
	}
}

export async function mainLaneCommits(
	repo: string,
	commits: string[],
): Promise<string[]> {
	if (!commits.length) return [];
	try {
		const main = await proofMainHead(repo);
		const landed: string[] = [];
		for (const sha of commits) {
			if (!(await gitCommitExists(repo, sha)))
				throw new Error(
					`Commit ${sha} is missing from the product checkout after checking origin/main`,
				);
			if (await gitIsAncestor(repo, sha, main)) landed.push(sha);
		}
		return landed;
	} catch (error) {
		throw new LaneCommitFetchError(String(error));
	}
}

/** The GitHub owner/name of the checkout's origin, when it has one. */
export async function checkoutRepository(
	repo: string,
): Promise<string | undefined> {
	try {
		return githubRepository(
			await gitOutput(repo, ["config", "--get", "remote.origin.url"]),
		);
	} catch {
		return undefined;
	}
}

/**
 * Checks a result that says it changed nothing because earlier commits
 * already meet the outcome. Returns why the claim is not proven, or nothing
 * when every cited commit is on origin/main and the checkout holds no change
 * of its own. The session's text is never the proof.
 */
export async function existingLaneCommits(
	repo: string,
	cited: string[],
): Promise<string | undefined> {
	const main = await readProofMain(repo);
	for (const sha of cited)
		if (
			!(await gitCommitExists(repo, sha)) ||
			!(await gitIsAncestor(repo, sha, main))
		)
			return `${sha.slice(0, 12)} is not on origin/main`;
	const unpushed = await unpushedLaneCommits(repo, main);
	if (unpushed.length)
		return `the checkout has ${unpushed.length} commit${unpushed.length === 1 ? " that is" : "s that are"} not on origin/main`;
	if (await gitOutput(repo, ["status", "--porcelain", "--untracked-files=no"]))
		return "the checkout has uncommitted changes to tracked files";
}
