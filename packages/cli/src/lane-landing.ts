import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { LaneResultDeclaration } from "./lane-result-schema";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isOwnCheckout } from "./attempt-mark";
import { laneChildEnv } from "./lane-child-env";
import { runDependencySeedJob } from "./lane-dependency-seed-job";
import { tedixConfigDir } from "./lane-retention-config";
import { unpushedLaneCommits } from "./lane-unpushed";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import {
	pushTicketRefusal,
	pushTicketState,
	readPushTicket,
	type PushTicket,
} from "../../../scripts/dev/push-ticket";
import { laneCheckoutInterrupted, gitOutput } from "./lane-git";

export {
	checkoutRepository,
	existingLaneCommits,
	LaneCommitFetchError,
	laneCommitTrailers,
	laneLandingBrief,
	landedLaneCommits,
	mainLaneCommits,
	mainWorkCommits,
} from "./lane-landing-commits";

export const MAX_PUSH_CONFLICT_FOLLOW_UPS = 2;

export type LanePush = Pick<PushTicket, "id" | "refusal"> &
	Partial<Pick<PushTicket, "head" | "landedSha" | "publish">> & {
		state: string;
	};

/** Read only tickets owned by this run. Git ancestry is still checked separately. */
export async function inspectLanePush(
	repo: string,
	workItemId: string,
	session: string,
): Promise<LanePush | undefined> {
	const owned = await laneTicket(repo, workItemId, session);
	if (!owned) return;
	const { common, id, ticket } = owned;
	const state = pushTicketState(ticket);
	return {
		id,
		state,
		head: ticket.head,
		landedSha: ticket.landedSha,
		publish: ticket.publish,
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
	const { common, id, ticket } = owned;
	// A tedi's commit is checked before its ticket takes a place in the queue.
	if (!ticket.assigned && !existsSync(join(common, "push-queue", id))) return;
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

export async function installLaneDependencies(repo: string) {
	// A repository without a Bun lockfile has nothing this step can install.
	if (
		!existsSync(join(repo, "bun.lock")) &&
		!existsSync(join(repo, "bun.lockb"))
	)
		return;
	// Its packages were installed before the tedi's first command, and an
	// install would run scripts the tedi may have changed.
	if (await isOwnCheckout(repo)) return;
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
	// This push would run the tedi's code; assigned-publish.ts lands such work.
	if (await isOwnCheckout(repo)) return false;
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
