import { isRecord } from "@tedix/api-contract/utils/is-record";
import { githubRepository } from "./lane-result";
import type { LaneResultDeclaration } from "./lane-result-schema";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { laneChildEnv } from "./lane-child-env";
import { runDependencySeedJob } from "./lane-dependency-seed-job";
import { tedixConfigDir } from "./lane-retention-config";
import { unpushedLaneCommits } from "./lane-unpushed";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import {
	pushTicketRefusal,
	pushTicketState,
	readPushTicket,
} from "../../../scripts/dev/push-ticket";
import { laneCheckoutInterrupted, gitOutput, gitSucceeds } from "./lane-git";
import { fetchOriginMain } from "./lane-source-refresh";

export const MAX_PUSH_CONFLICT_FOLLOW_UPS = 2;

/** Read only tickets owned by this run. Git ancestry is still checked separately. */
export async function inspectLanePush(
	repo: string,
	workItemId: string,
	session: string,
) {
	const owned = await laneTicket(repo, workItemId, session);
	if (!owned) return;
	const { common, id, ticket } = owned;
	const state = pushTicketState(ticket);
	return {
		id,
		state,
		refusal:
			state === "failed" || state === "interrupted"
				? pushTicketRefusal(common, ticket)
				: undefined,
	};
}

/**
 * Withdraws this run's push from the queue while it still waits there.
 * Called when the dispatcher stops a run: its Attempt can no longer
 * authorize the push, and on 15 Dec 2026 ~40 of 61 queued pushes were such
 * leftovers, each costing every train a retry window. A worker that holds
 * the lock or rides the running train is left alone; the gate refuses it.
 * Returns the withdrawn ticket ID.
 */
export async function withdrawLanePush(
	repo: string,
	workItemId: string,
	session: string,
): Promise<string | undefined> {
	const owned = await laneTicket(repo, workItemId, session);
	if (!owned || pushTicketState(owned.ticket) !== "pending") return;
	const { common, id } = owned;
	if (!existsSync(join(common, "push-queue", id))) return;
	let holder: unknown;
	try {
		holder = JSON.parse(readFileSync(join(common, "push-queue.lock"), "utf8"));
	} catch {}
	const pid = Number(id.split("-")[1]);
	if (
		isRecord(holder) &&
		(holder.pid === pid ||
			(Array.isArray(holder.lanes) && holder.lanes.includes(id)))
	)
		return;
	// The ID names a PID; never signal a process that reused it.
	const command = await promisify(execFile)("ps", [
		"-o",
		"command=",
		"-p",
		`${pid}`,
	])
		.then(({ stdout }) => stdout)
		.catch(() => "");
	if (!command.includes("scripts/dev/push-queue.ts")) return;
	process.kill(pid, "SIGUSR2");
	return id;
}

async function laneTicket(repo: string, workItemId: string, session: string) {
	if (!existsSync(join(repo, ".git"))) return;
	const [common, pointer] = (
		await gitOutput(repo, [
			"rev-parse",
			"--path-format=absolute",
			"--git-common-dir",
			"--git-path",
			"tedix-push-ticket",
		])
	).split("\n");
	if (!common || !pointer) return;
	let id: string;
	try {
		id = readFileSync(pointer, "utf8").trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const ticket = readPushTicket(common, id);
	if (
		!ticket ||
		ticket.dryRun ||
		ticket.work !== workItemId ||
		ticket.session !== session
	)
		return;
	return { common, id, ticket };
}

/** The single-sentence refusal printed by the push queue and train. */
export function isPushConflict(
	result: LaneResultDeclaration | undefined,
): boolean {
	return (
		result?.outcome === "incomplete" &&
		result.remaining
			.trimStart()
			.startsWith(
				"Push refused: this change conflicts with origin/main or with a change published just before it;",
			)
	);
}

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
	return `To land a change in this repository: run the type-check and the focused tests of what you changed, then ${push}.${queueHelp} Do not run a whole workspace's or the whole repository's test suite locally unless this task asks for it. Run the type-check, tests and push in the foreground; never end a turn while a background command or monitor you started is still running, because the run settles when your turn ends. The push can wait in a queue for tens of minutes: keep the turn open until it prints that it pushed or why it was refused, because your Attempt and its credential end with the turn and a push still queued then is refused at Work authorization. If your command times out, the push keeps its place in the queue; follow the log it named until it finishes. If the push is refused, do not wait and do not keep retrying: copy its one-sentence reason into a comment on this Work and end the turn. The dispatcher can send a follow-up for a push conflict. If your commits are not on origin/main, end with outcome=incomplete and that sentence as remaining. If the change is on main and only a later check is open, end with outcome=landed_unverified. If the work was already on origin/main before you started, change nothing and name those commits in existingCommits: if they are already deployed (or no deploy is owed) and you verified the live outcome with Attempt evidence (\`work submit-evidence <id> --claim-key verification --evidence-kind test_report --evidence <uri>\` cited in evidenceRefs), end with outcome=completed and existingCommits; otherwise end with outcome=landed_unverified, existingCommits and unverified. If the accepted result instead lands in another repository under the same GitHub owner, add repositoryProof with repository and commitSha. Include runId and workflowName if known. Settlement verifies target-main ancestry and the latest run of the successful workflow.\n`;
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

export async function landedLaneCommits(
	repo: string,
	base: string,
	finalMessage: string,
	deps: {
		fetch: (repo: string) => void | Promise<void>;
		sleep: (ms: number) => Promise<void>;
	} = {
		fetch: async (repo) => {
			await fetchOriginMain(repo, ["--no-tags"]);
		},
		sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
	},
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
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			await deps.fetch(repo);
			break;
		} catch (error) {
			if (attempt === 2) throw new LaneCommitFetchError(String(error));
			await deps.sleep(1000 * 2 ** attempt);
		}
	}
	const isAncestor = (sha: string, of: string) =>
		gitSucceeds(repo, ["merge-base", "--is-ancestor", sha, of]);
	const landed: string[] = [];
	const historical: Array<{
		sha: string;
		session: string;
		committedAt: number;
	}> = [];
	for (const sha of candidates) {
		if (!(await isAncestor(sha, "refs/remotes/origin/main"))) continue;
		if (!attribution) {
			if (!(await isAncestor(sha, base))) landed.push(sha);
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
		if (!(await isAncestor(sha, base))) {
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
	{ fetch = true } = {},
): Promise<string[]> {
	try {
		if (fetch) await fetchOriginMain(repo, ["--no-tags"]);
		const candidates = (
			await gitOutput(repo, [
				"log",
				"refs/remotes/origin/main",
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
		await fetchOriginMain(repo, ["--no-tags"]);
		const landed: string[] = [];
		for (const sha of commits) {
			if (!(await gitSucceeds(repo, ["cat-file", "-e", `${sha}^{commit}`])))
				throw new Error(
					`Commit ${sha} is missing from the product checkout after fetching origin/main`,
				);
			if (
				await gitSucceeds(repo, [
					"merge-base",
					"--is-ancestor",
					sha,
					"refs/remotes/origin/main",
				])
			)
				landed.push(sha);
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
	try {
		await fetchOriginMain(repo, ["--no-tags"]);
	} catch (error) {
		throw new LaneCommitFetchError(String(error));
	}
	for (const sha of cited)
		if (
			!(await gitSucceeds(repo, [
				"merge-base",
				"--is-ancestor",
				`${sha}^{commit}`,
				"refs/remotes/origin/main",
			]))
		)
			return `${sha.slice(0, 12)} is not on origin/main`;
	const unpushed = await unpushedLaneCommits(repo);
	if (unpushed.length)
		return `the checkout has ${unpushed.length} commit${unpushed.length === 1 ? " that is" : "s that are"} not on origin/main`;
	if (await gitOutput(repo, ["status", "--porcelain", "--untracked-files=no"]))
		return "the checkout has uncommitted changes to tracked files";
}
export async function installLaneDependencies(repo: string) {
	// A repository without a Bun lockfile has nothing this step can install.
	if (
		!existsSync(join(repo, "bun.lock")) &&
		!existsSync(join(repo, "bun.lockb"))
	)
		return;
	const configDir = tedixConfigDir(process.env);
	try {
		await runDependencySeedJob("restore", repo, configDir);
	} catch {}
	await promisify(execFile)("bun", ["install", "--frozen-lockfile"], {
		cwd: repo,
		env: laneChildEnv(),
		timeout: 300_000,
		maxBuffer: 10 * 1024 * 1024,
	});
	try {
		await runDependencySeedJob("save", repo, configDir);
	} catch {}
}

export async function canPushRetainedLane(
	repo: string,
	workItemId: string,
	session: string,
) {
	if (!existsSync(join(repo, ".git")) || !existsSync(join(repo, "bun.lock")))
		return false;
	if (
		(await gitOutput(repo, ["status", "--porcelain"])) ||
		(await laneCheckoutInterrupted(repo))
	)
		return false;
	const commits = await unpushedLaneCommits(repo);
	for (const [index, sha] of commits.entries()) {
		const trailers = (
			await gitOutput(repo, [
				"show",
				"-s",
				"--format=%(trailers:only,unfold)",
				sha,
			])
		).split("\n");
		const work = trailers.filter((line) => /^Work-Item:/i.test(line));
		if (work.length !== 1 || work[0] !== `Work-Item: ${workItemId}`)
			return false;
		// The queue identifies its ticket by the tip's session trailer.
		if (index === 0) {
			const agents = trailers.filter((line) => /^Agent-Session:/i.test(line));
			if (agents.length !== 1 || agents[0] !== `Agent-Session: ${session}`)
				return false;
		}
	}
	return commits.length > 0;
}

export async function pushRetainedLane(repo: string, env: NodeJS.ProcessEnv) {
	try {
		await promisify(execFile)("bun", ["run", "push", "--detach"], {
			cwd: repo,
			env: detachedGitEnv(env),
			maxBuffer: 16 * 1024 * 1024,
		});
	} catch (error) {
		const { stdout, stderr } = error as { stdout?: string; stderr?: string };
		return (
			`${stdout ?? ""}\n${stderr ?? ""}`
				.split("\n")
				.find((line) => line.startsWith("Push refused:"))
				?.slice(0, 400) || "The runner's push command failed."
		);
	}
}
