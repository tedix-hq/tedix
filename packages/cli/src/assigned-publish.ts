import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	atomicWrite,
	isAlive,
	validPushTicket,
	type PublishReport,
} from "../../../scripts/dev/push-ticket";
import { PublishTimeout, TIMED_OUT } from "../../../scripts/dev/push-timeout";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import type { DispatcherCall } from "./lane-dispatch-gateway";
import { gitOutput, publishTimeLeft } from "./lane-git";

/**
 * Publishing a tedi's own commit, while the Mac's owner has both switches on.
 * The checks and the push are scripts/dev/assigned-publish.ts from
 * origin/main; the runner starts them, waits, and tells the tedi and the Work.
 */

/** How often a failed check or a conflict goes back to the tedi. */
export const MAX_PUBLISH_FOLLOW_UPS = 2;

const quietGit = (repo: string, args: string[]) =>
	gitOutput(repo, ["-c", "core.hooksPath=/dev/null", ...args]);

/** The facts the server needs to answer for exactly this live Attempt. */
export type PublishAttempt = {
	attemptId: string;
	workItemId: string;
	workVersion: number;
	session: string;
	machine: string;
	/** For Work the runner never publishes without a review. */
	forReview?: boolean;
};

/** Why this Work's commits are always reviewed, whatever they change. */
export function workNeedsPublishReview(item: {
	riskLevel?: unknown;
	reviewPolicy?: unknown;
	metadata?: Record<string, unknown> | null;
}): string | undefined {
	if (item.riskLevel !== "low" && item.riskLevel !== "medium")
		return `its Work has ${typeof item.riskLevel === "string" ? item.riskLevel : "unknown"} risk`;
	if (item.reviewPolicy === "approval")
		return "its Work needs a person's approval";
	if (item.metadata?.destructive === true)
		return "its Work deletes or overwrites data";
	return;
}

/** Keeps the commit when the run's checkout is removed. */
export async function keepForReview(
	repo: string,
	{ itemId, version }: { itemId: string; version: number },
) {
	const commitSha = await gitOutput(repo, ["rev-parse", "HEAD"]);
	const ref = `refs/lane-evicted/${itemId}-${version}/review-${commitSha.slice(0, 12)}`;
	await quietGit(repo, ["update-ref", ref, commitSha]);
	return { commitSha, ref };
}

/** The published commits of this run; the last one when Git cannot say. */
export async function publishedCommits(
	repo: string,
	landedSha: string,
	{ session, baseCommit }: { session?: string; baseCommit?: string },
) {
	if (!session || !baseCommit) return [landedSha];
	const listed = await gitOutput(repo, [
		"rev-list",
		"--max-count=50",
		"--fixed-strings",
		`--grep=Agent-Session: ${session}`,
		landedSha,
		`^${baseCommit}`,
	]).catch(() => "");
	return [...new Set([landedSha, ...listed.split("\n").filter(Boolean)])].slice(
		0,
		50,
	);
}

/** Both switches, asked as the Attempt's own session. No answer means off. */
export async function publishSwitchesOn(
	call: DispatcherCall,
	{ machine, ...publishAttempt }: PublishAttempt,
	executorKey?: string,
): Promise<boolean> {
	try {
		const answer = await call<{
			grants?: { tool: string; active: boolean }[];
		}>(
			[
				"code",
				`async () => await tedis.list_machine_grants(${JSON.stringify({ machine, publishAttempt })})`,
			],
			publishAttempt.session,
			executorKey,
		);
		const on = new Set(
			answer?.grants?.filter(({ active }) => active).map(({ tool }) => tool),
		);
		return on.has("attempt_checkout") && on.has("attempt_publish");
	} catch {
		return false;
	}
}

/** What the tedi reads instead of the push instructions. */
export const assignedLandingBrief = `To land a change in this repository: run the type-check and the focused tests of what you changed, commit, and end your turn. Do not push. After your turn the runner checks your commit in a sandbox, moves it onto the newest origin/main if that causes no conflict, and publishes it in your name. Leave no uncommitted or untracked files. If a check fails or the change conflicts, you get the reason and can fix it on this same Attempt. A change to a sensitive area, or on Work with high risk, is not published by the runner: another agent reviews it first and publishes it or sends it back with findings, and this Work then continues by itself. When your commit is ready, declare your result as if it were on main: end with outcome=completed, or with outcome=landed_unverified if something can only be confirmed after it is live. If you are not finished, end with outcome=incomplete; the runner then publishes nothing.\n`;

/** The next turn's text after a check failed or the change conflicted. */
export const publishFollowUp = ({ result, reason }: PublishReport) =>
	`The runner did not publish your commit: ${reason}\n\n${
		result === "conflict"
			? "That origin/main commit is already in this checkout's Git data; you need no network. Rebase your commits onto it, resolve the conflicts so that both changes stay, and run the focused checks."
			: "Fix this in the same checkout, run the focused checks and commit."
	} Then end your turn again. Do not push: the runner checks and publishes the new commit.`;

/**
 * Starts the queue's worker for this commit and returns once its ticket
 * exists. The worker runs in a checkout of the runner that holds origin/main's
 * scripts and nothing else, so no file of the tedi's can be loaded.
 * False when origin/main cannot publish this way yet.
 */
export async function startAssignedPublish(options: {
	repo: string;
	runDirectory: string;
	request: PublishAttempt & { head: string; risk: unknown };
	env: NodeJS.ProcessEnv;
}): Promise<boolean> {
	const { repo, runDirectory, request, env } = options;
	const checkout = publishCheckout(runDirectory);
	if (existsSync(join(checkout, ".git"))) {
		const pointer = await ticketPointer(checkout);
		const id = existsSync(pointer) ? readFileSync(pointer, "utf8").trim() : "";
		if (validPushTicket(id) && isAlive(Number(id.split("-")[1]))) {
			atomicWrite(await ticketPointer(repo), id);
			// It may still be starting and have no receipt to inspect.
			const elapsed = Date.now() - Number(id.split("-")[0]);
			throw new PublishTimeout(
				"Waiting for the previous publish worker to report",
				elapsed,
				elapsed,
			);
		}
	}
	await removePublishCheckout(repo, runDirectory);
	const main = "refs/remotes/origin/main";
	await quietGit(repo, [
		"worktree",
		"add",
		"--quiet",
		"--detach",
		"--no-checkout",
		checkout,
		main,
	]);
	await quietGit(checkout, ["checkout", main, "--", "scripts"]);
	if (!existsSync(join(checkout, "scripts/dev/assigned-publish.ts")))
		return false;
	const requestFile = join(checkout, "request.json");
	writeFileSync(requestFile, JSON.stringify(request), { mode: 0o600 });
	// Resolve both paths before launching. The detached worker can outlive
	// the command that waits for its ticket.
	const [sourcePointer, workerPointer] = await Promise.all([
		ticketPointer(repo),
		ticketPointer(checkout),
	]);
	const step = "Starting the publish queue";
	const limit = publishTimeLeft(step, 5 * 60_000);
	const started = performance.now();
	try {
		await promisify(execFile)(
			"bun",
			[
				join(checkout, "scripts/dev/push-queue.ts"),
				"--detach",
				"--assigned",
				requestFile,
			],
			{
				cwd: checkout,
				env: detachedGitEnv(env),
				maxBuffer: 16 * 1024 * 1024,
				timeout: limit,
				killSignal: "SIGKILL",
			},
		);
	} catch (error) {
		const failure = error as {
			signal?: string;
			killed?: boolean;
			code?: number;
			stderr?: string;
		};
		if (failure.killed && failure.signal === "SIGKILL")
			throw new PublishTimeout(step, performance.now() - started, limit);
		if (failure.code === TIMED_OUT && failure.stderr)
			throw new PublishTimeout(
				step,
				performance.now() - started,
				limit,
				failure.stderr.trim().split("\n").at(-1),
			);
		throw error;
	} finally {
		// Copy even if the follower timed out after the ticket was written.
		if (existsSync(workerPointer))
			atomicWrite(sourcePointer, readFileSync(workerPointer, "utf8"));
	}
	return true;
}

const ticketPointer = (checkout: string) =>
	gitOutput(checkout, [
		"rev-parse",
		"--path-format=absolute",
		"--git-path",
		"tedix-push-ticket",
	]);

/** So the result of an earlier commit never stands in for this one's. */
export async function forgetTicket(repo: string) {
	rmSync(await ticketPointer(repo), { force: true });
}

const publishCheckout = (runDirectory: string) => join(runDirectory, "publish");

/** Only once its worker has ended. */
export async function removePublishCheckout(
	repo: string,
	runDirectory: string,
) {
	const checkout = publishCheckout(runDirectory);
	if (!existsSync(checkout)) return;
	await quietGit(repo, ["worktree", "remove", "--force", checkout]).catch(
		async (error) => {
			if (error instanceof PublishTimeout) throw error;
			rmSync(checkout, { recursive: true, force: true });
			await quietGit(repo, ["worktree", "prune"]);
		},
	);
}

/** Moves the run's checkout to the published commits, which prove the landing. */
export async function followPublished(repo: string, landedSha: string) {
	if ((await gitOutput(repo, ["rev-parse", "HEAD"])) === landedSha) return;
	await quietGit(repo, ["reset", "--quiet", "--keep", landedSha]).catch(() =>
		// A file in the way keeps its content; the commits still count.
		quietGit(repo, ["update-ref", "--no-deref", "HEAD", landedSha]),
	);
}

/** What the Work's history says about a change no agent has reviewed. */
export function publishedNote(
	{ checks = [], rebased }: PublishReport,
	landedSha: string,
) {
	return `The runner published this change to main for the tedi as ${landedSha}. No agent reviewed it first; a different agent checks it when this Work is handed in. These checks passed in a sandbox: ${checks.join(", ")}. ${
		rebased
			? "The runner moved the commits onto a newer origin/main without conflicts and changed nothing else."
			: "The runner changed nothing in the commits."
	}`;
}
