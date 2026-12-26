/**
 * Publishes a tedi's checked everyday commit for the runner. push-queue.ts
 * runs it for `--assigned <request file>` from its copy of origin/main's
 * scripts, in a checkout of the runner that holds no files.
 *
 * Nothing the tedi wrote may run with the owner's rights, so these commits
 * never take the normal way: their ticket has no lane, so no shared train
 * picks them up, and the push runs the hook in assigned-hooks/ instead of the
 * repository's pre-push gates. The gates run in assigned-checks.ts, in
 * throwaway containers. The commits are read as Git objects only.
 *
 * The runner changes one thing: it moves the commits onto a newer origin/main
 * when that causes no conflict. Author, message and dates stay.
 */
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { detachedGitEnv } from "../oss/git-env";
import { assignedChecks } from "./assigned-checks";
import { assignedPublishReviewReason } from "./assigned-publish-policy";
import { liveReader } from "./push-authorization";
import { fetchPushMain } from "./push-fetch";
import type { PublishReport } from "./push-ticket";
import {
	assignedGit,
	CANDIDATE_TIMEOUT_MS,
	GIT_TIMEOUT_MS,
	pushLoadBudget,
	PUSH_HOLD_MS,
	PublishTimeout,
	runBounded,
	TIMED_OUT,
} from "./push-timeout";

export type PublishRequest = {
	head: string;
	workItemId: string;
	workVersion: number;
	attemptId: string;
	session: string;
	/** This Mac's name in Tedix; the switches belong to one tedi on one Mac. */
	machine: string;
	risk: unknown;
};

const REQUEST_ENV = "TEDIX_ASSIGNED_PUBLISH_REQUEST";
const HOOKS = join(import.meta.dir, "assigned-hooks");
const HOOK_STOP = "assigned-publish-stopped: ";
const MAX_MAIN_MOVES = 3;
const SWITCHES = ["attempt_checkout", "attempt_publish"];
const OFF =
	"the owner's switches for this task are no longer both on, or its Attempt or Work version has changed";

/** Why a commit was not published, in words the tedi and the Work can use. */
class NotPublished extends Error {
	constructor(
		readonly result: Exclude<PublishReport["result"], "landed">,
		reason: string,
		readonly checks?: string[],
	) {
		super(reason);
	}
}

function readPublishRequest(file: string): PublishRequest {
	const request = JSON.parse(readFileSync(file, "utf8")) as PublishRequest;
	if (
		!/^[0-9a-f]{40}$/.test(request.head) ||
		!Number.isSafeInteger(request.workVersion) ||
		![
			request.workItemId,
			request.attemptId,
			request.session,
			request.machine,
		].every((value) => typeof value === "string" && value !== "")
	)
		throw new Error("The publish request is incomplete");
	return request;
}

/**
 * Whether the server says, now, that both switches are on for this live
 * Attempt and Work version. No answer is "unknown" and never publishes.
 */
async function publishAllowed(
	cwd: string,
	request: PublishRequest,
	tries = 3,
): Promise<"on" | "off" | "unknown"> {
	const { attemptId, workItemId, workVersion, session, machine } = request;
	const input = JSON.stringify({
		machine,
		publishAttempt: { attemptId, workItemId, workVersion, session },
	});
	for (let left = tries; left > 0; left--) {
		try {
			const { grants } = (await liveReader(cwd).read([
				"code",
				`async () => await tedis.list_machine_grants(${input})`,
				"--json",
			])) as {
				grants: { tool: string; machine: string; active: boolean }[];
			};
			const on = new Set(
				grants
					.filter(
						(grant) =>
							grant.active === true &&
							grant.machine.toLowerCase() === machine.toLowerCase(),
					)
					.map((grant) => grant.tool),
			);
			return SWITCHES.every((tool) => on.has(tool)) ? "on" : "off";
		} catch (error) {
			console.error(
				`push: Tedix did not answer whether this may be published: ${error instanceof Error ? error.message : String(error)}`,
			);
			if (left > 1) await Bun.sleep(3000);
		}
	}
	return "unknown";
}

function problem(error: unknown): PublishReport {
	if (error instanceof PublishTimeout)
		return { result: "deferred", reason: error.message };
	if (!(error instanceof NotPublished))
		return { result: "stopped", reason: String(error) };
	const { result, message, checks } = error;
	return {
		result,
		reason:
			result === "review"
				? `another agent has to review this change first (${message})`
				: message,
		checks,
	};
}

async function mustBeAllowed(cwd: string, request: PublishRequest) {
	const answer = await publishAllowed(cwd, request);
	if (answer !== "on")
		throw new NotPublished(
			"stopped",
			answer === "off"
				? OFF
				: "Tedix could not confirm that the owner's switches are on",
		);
}

function gitIn(cwd: string, deadline: () => number) {
	const run = (args: string[], input?: string, env?: NodeJS.ProcessEnv) => {
		const read = [
			"rev-list",
			"merge-base",
			"show",
			"cat-file",
			"rev-parse",
			"remote",
		].includes(args[0]!);
		return assignedGit(
			["--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args],
			{
				cwd,
				input,
				env: { ...detachedGitEnv(), ...env },
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			},
			deadline(),
			read,
		);
	};
	const read = (args: string[], input?: string, env?: NodeJS.ProcessEnv) => {
		const result = run(args, input, env);
		if (result.status !== 0)
			throw new Error(`git ${args[0]} failed: ${result.stderr?.trim()}`);
		return result.stdout.trim();
	};
	return { run, read };
}

/** Replays the commits on `main` as Git objects; writes no file of theirs. */
function carryOnto(
	git: ReturnType<typeof gitIn>,
	head: string,
	main: string,
): string {
	const range = `${main}..${head}`;
	if (git.read(["rev-list", "--min-parents=2", range]))
		throw new NotPublished("review", "The commits hold a merge");
	const fork = git.read(["merge-base", main, head]);
	if (fork === head)
		throw new NotPublished("stopped", "origin/main already has this commit");
	if (fork === main) return head;
	let tip = main;
	for (const commit of git
		.read(["rev-list", "--reverse", "--topo-order", range])
		.split("\n")) {
		const merged = git.run([
			"merge-tree",
			"--write-tree",
			"--no-messages",
			`--merge-base=${commit}^`,
			tip,
			commit,
		]);
		if (merged.status === 1)
			throw new NotPublished(
				"conflict",
				`this change conflicts with origin/main at ${main} in ${
					[
						...new Set(
							merged.stdout
								.split("\n")
								.slice(1)
								.map((line) => line.split("\t")[1])
								.filter(Boolean),
						),
					].join(", ") || "a changed file"
				}`,
			);
		if (merged.status !== 0)
			throw new Error(`git merge-tree failed: ${merged.stderr?.trim()}`);
		const [name, email, date] = git
			.read(["show", "-s", "--format=%an%n%ae%n%aI", commit])
			.split("\n");
		const message = git
			.read(["cat-file", "commit", commit])
			.split("\n\n")
			.slice(1)
			.join("\n\n");
		tip = git.read(
			["commit-tree", merged.stdout.trim(), "-p", tip],
			`${message}\n`,
			{
				GIT_AUTHOR_NAME: name,
				GIT_AUTHOR_EMAIL: email,
				GIT_AUTHOR_DATE: date,
			},
		);
	}
	return tip;
}

export function assignedPublish(options: {
	cwd: string;
	common: string;
	requestFile: string;
	/** Takes a lock file, or answers false while another process holds it. */
	acquire: (file: string) => boolean;
}) {
	const { cwd, common, requestFile } = options;
	const request = readPublishRequest(requestFile);
	let deadline = Date.now() + PUSH_HOLD_MS;
	const git = gitIn(cwd, () => deadline);
	let head = request.head;
	/** The origin/main on which `head` was judged and checked. */
	let base: string | undefined;
	let checks: string[] = [];
	let attemptedSha: string | undefined;

	const check = async (main: string, commit: string) => {
		// One run fills most of Docker's memory.
		const lock = join(common, "assigned-checks.lock");
		const started = performance.now();
		const left = deadline - Date.now();
		while (!options.acquire(lock)) {
			if (Date.now() >= deadline)
				throw new PublishTimeout(
					"Waiting for the sandbox checks",
					performance.now() - started,
					left,
				);
			await Bun.sleep(2000);
		}
		const release = () => rmSync(lock, { force: true });
		process.once("exit", release);
		try {
			return await assignedChecks({
				repo: cwd,
				base: main,
				head: commit,
				remoteUrl: git.read(["remote", "get-url", "--push", "origin"]),
			});
		} finally {
			process.off("exit", release);
			release();
		}
	};

	const fetchMain = () => {
		const started = performance.now();
		const limit = Math.min(GIT_TIMEOUT_MS, deadline - Date.now());
		const fetched = fetchPushMain(cwd, detachedGitEnv(), Date.now() + limit);
		if (fetched.status === TIMED_OUT)
			throw new PublishTimeout(
				"git fetch origin/main",
				performance.now() - started,
				limit,
			);
		return fetched.status === 0;
	};

	/** False when origin/main could not be read; the caller tries again. */
	const prepare = async (): Promise<boolean> => {
		if (!fetchMain()) return false;
		const main = git.read(["rev-parse", "refs/remotes/origin/main"]);
		if (main === base) return true;
		const next = carryOnto(git, request.head, main);
		const review = assignedPublishReviewReason({
			repo: cwd,
			base: main,
			head: next,
			risk: request.risk,
			workItemId: request.workItemId,
			session: request.session,
			deadline,
		});
		if (review) throw new NotPublished("review", review);
		// Names the new commits, so Git keeps them and the checks can fetch them.
		git.read(["update-ref", "--no-deref", "HEAD", next]);
		console.log(`push: checking ${next} on ${main} in the sandbox.`);
		const result = await check(main, next);
		for (const { name, outcome, ms, output } of result.checks)
			console.log(
				`push: ${name}: ${outcome} in ${Math.round(ms / 1000)} s${output ? `\n${output}` : ""}`,
			);
		const names = result.checks.map(({ name }) => name);
		if (result.outcome === "unavailable")
			throw new NotPublished(
				"deferred",
				`The checks could not run, so nothing was published: ${result.reason}`,
			);
		if (result.outcome === "failed")
			throw new NotPublished(
				"failed",
				[
					result.reason ?? "A check failed",
					...result.checks
						.filter(({ outcome }) => outcome === "failed")
						.map(
							({ name, output }) => `${name}:\n${(output ?? "").slice(-1500)}`,
						),
				]
					.join("\n\n")
					.slice(0, 4000),
				names,
			);
		if (result.outcome !== "passed" || !names.length)
			throw new NotPublished(
				"review",
				result.reason ?? "The checks gave no result",
				names,
			);
		base = main;
		head = next;
		checks = names;
		return true;
	};

	const send = (): "landed" | "moved" | "retry" => {
		// Git skips a hook that is missing or not executable, and pushes.
		if (!(statSync(join(HOOKS, "pre-push")).mode & 0o111))
			throw new Error("The hook for assigned commits cannot run");
		const pushStarted = performance.now();
		const limit = Math.min(
			pushLoadBudget(CANDIDATE_TIMEOUT_MS),
			deadline - Date.now(),
		);
		attemptedSha = head;
		const push = runBounded(
			[
				"git",
				"-c",
				`core.hooksPath=${HOOKS}`,
				"push",
				"--no-follow-tags",
				"origin",
				`${head}:refs/heads/main`,
			],
			limit,
			{
				cwd,
				encoding: "utf8",
				maxBuffer: 16 * 1024 * 1024,
				env: {
					...detachedGitEnv(),
					[REQUEST_ENV]: JSON.stringify({ requestFile, base, head }),
				},
			},
		);
		const output = `${push.stdout ?? ""}\n${push.stderr ?? ""}`.trim();
		if (output) console.log(output);
		if (push.status === 0) return "landed";
		const timeout =
			push.status === TIMED_OUT
				? new PublishTimeout("git push", performance.now() - pushStarted, limit)
				: undefined;
		const stopped = output
			.split("\n")
			.find((line) => line.startsWith(HOOK_STOP))
			?.slice(HOOK_STOP.length);
		if (stopped) throw new NotPublished("stopped", stopped);
		// A killed or refused push may still have arrived, or lost a race.
		if (!fetchMain()) {
			if (timeout) throw timeout;
			return "retry";
		}
		const onMain = git.run([
			"merge-base",
			"--is-ancestor",
			head,
			"refs/remotes/origin/main",
		]);
		if (onMain.status === 0) return "landed";
		if (git.read(["rev-parse", "refs/remotes/origin/main"]) !== base)
			return "moved";
		if (timeout) throw timeout;
		throw new NotPublished("stopped", "the remote refused the push");
	};

	return {
		request,
		/** Judges and checks the change before it takes a place in the queue. */
		async beforeQueue(): Promise<PublishReport | undefined> {
			try {
				await mustBeAllowed(cwd, request);
				for (let left = 3; !(await prepare()); left--) {
					if (left === 1)
						throw new NotPublished(
							"stopped",
							"origin/main could not be fetched",
						);
					await Bun.sleep(GIT_TIMEOUT_MS / 4);
				}
			} catch (error) {
				return problem(error);
			}
		},
		/** Asked while the ticket waits; only an explicit "off" ends the wait. */
		switchedOff: async (): Promise<PublishReport | undefined> =>
			(await publishAllowed(cwd, request, 1)) === "off"
				? { result: "stopped", reason: OFF }
				: undefined,
		/**
		 * Runs while holding the queue's lock and checks again only if main moved.
		 * Nothing when origin/main did not answer: the ticket queues once more.
		 */
		async publish(
			holdDeadline: number,
		): Promise<{ landedSha?: string; report: PublishReport } | undefined> {
			deadline = holdDeadline;
			try {
				for (let move = 0; move < MAX_MAIN_MOVES; move++) {
					if (!(await prepare())) return;
					const sent = send();
					if (sent === "retry") return;
					if (sent === "landed")
						return {
							landedSha: head,
							report: {
								result: "landed",
								checks,
								rebased: head !== request.head,
							},
						};
				}
				throw new NotPublished(
					"stopped",
					"origin/main moved every time this change was checked",
				);
			} catch (error) {
				const report = problem(error);
				if (report.result === "deferred" && attemptedSha)
					Object.assign(report, {
						attemptedSha,
						checks,
						rebased: attemptedSha !== request.head,
					});
				return { report };
			}
		},
	};
}

/** The hook of assigned-hooks/: the last question before Git sends the refs. */
if (import.meta.main) {
	const stop = (reason: string) => {
		console.error(`${HOOK_STOP}${reason}`);
		process.exit(1);
	};
	try {
		const { requestFile, base, head } = JSON.parse(process.env[REQUEST_ENV]!);
		const updates = readFileSync(0, "utf8").trim().split("\n");
		const [, sha, ref, before] = updates[0]!.split(" ");
		if (updates.length !== 1 || sha !== head || ref !== "refs/heads/main")
			stop("the push does not match the checked commit");
		// Not a stop: the queue sees that main moved and checks again.
		if (before !== base) {
			console.error("push: origin/main moved after the checks.");
			process.exit(1);
		}
		await mustBeAllowed(process.cwd(), readPublishRequest(requestFile));
	} catch (error) {
		stop(error instanceof Error ? error.message : String(error));
	}
}
