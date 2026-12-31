import { existsSync } from "node:fs";
import type { DispatchItem } from "./lane-dispatch-projection";
import { gitOutput, laneCheckoutInterrupted, LANE_MAIN_REF } from "./lane-git";
import { readReceipt } from "./lane-receipt-io";
import type { LiveCheckout, Receipt } from "./lane-receipts";
import type { WorkRunner } from "./work-runner";

/** How often a blocked retry looks again at the turn that holds its checkout. */
const BLOCKED_RECHECK_MS = 5 * 60_000;

/** The later turn that still uses the checkout this receipt names. */
export function liveCheckout(row: Receipt): LiveCheckout | undefined {
	return row.liveCheckouts?.find((live) => live.repo === row.repo);
}

/**
 * A restarted run waits on a turn its thread already has. Reading that turn's
 * result sends the provider nothing, so a route in backoff does not hold it:
 * the thread may have finished and its lease is running out.
 */
export function collectsPendingTurn(row: Receipt | undefined) {
	return (
		!!row?.t3Turn &&
		!row.firstTurnPending &&
		!row.t3Turn.abandoned &&
		!row.t3Turn.stopRequested
	);
}

/**
 * The earlier run's Attempt lapsed, for example over a restart, and the multi-agent
 * app went on with its turn by itself. A new Attempt for that session joins the turn. A
 * Check is not joined: it is read again from the start.
 */
export function rejoinsLiveTurn(
	item: Pick<DispatchItem, "version" | "metadata">,
	row: Receipt | undefined,
): row is Receipt {
	return (
		item.metadata?.reviewStep !== "check" &&
		!!row?.session?.startsWith("t3:") &&
		row.version === item.version &&
		!row.approvalWait &&
		!row.t3Turn?.abandoned &&
		(row.outcome === "expired" ||
			(!row.attemptId && !!row.retainedAttemptId)) &&
		!!liveCheckout(row)
	);
}

function save(runner: Pick<WorkRunner, "path" | "save">, row: Receipt) {
	runner.save(runner.path({ id: row.itemId, version: row.version }), row);
}

/**
 * The session of an ended run started another turn in the same checkout, for
 * example when a background task finished. That turn, its processes and its
 * files are not the runner's to stop.
 */
export function recordLiveCheckout(
	runner: WorkRunner,
	row: Receipt,
	{ runId, laterRunId }: { runId: string; laterRunId: string },
) {
	if (!row.repo || !row.session || !row.t3Turn) return;
	(row.liveCheckouts ??= []).push({
		repo: row.repo,
		session: row.session,
		turn: { marker: row.t3Turn.marker, runId },
	});
	save(runner, row);
	runner.log(
		"checkout-in-use-by-later-turn",
		row.itemId,
		`${row.session} started ${laterRunId} after the recorded ${runId}; ${row.repo} is left to it`,
	);
}

export function releaseLiveCheckout(
	runner: WorkRunner,
	row: Receipt,
	ended: Pick<LiveCheckout, "repo">,
) {
	const left = row.liveCheckouts?.filter(({ repo }) => repo !== ended.repo);
	if (left?.length) row.liveCheckouts = left;
	else delete row.liveCheckouts;
	save(runner, row);
	runner.log(
		"later-turn-ended",
		row.itemId,
		`No turn uses ${ended.repo} any more`,
	);
}

/** Releases a checkout once its session is idle, whatever became of the Work. */
export async function watchLiveCheckouts(runner: WorkRunner, row: Receipt) {
	const busy = () =>
		runner.running.has(row.itemId) || runner.preparing.has(row.itemId);
	const key = `live-checkout:${row.itemId}:${row.version}`;
	if (busy() || Date.now() < (runner.recheckAfter.get(key) ?? 0)) return;
	runner.holdRecheck(key);
	for (const live of row.liveCheckouts ?? []) {
		const result = await runner.deps
			.t3StopRetainedTurn(live.session.slice("t3:".length), live.turn)
			.catch(() => undefined);
		if (result?.status !== "stopped" || busy()) continue;
		const path = runner.path({ id: row.itemId, version: row.version });
		if (!existsSync(path)) return;
		// The receipt can change while the session is read.
		const current = readReceipt(path);
		releaseLiveCheckout(runner, current, live);
		row.liveCheckouts = current.liveCheckouts;
	}
}

/** What a retry in another checkout would lose; undefined when nothing. */
async function workToRecover(item: DispatchItem, row: Receipt, repo: string) {
	if (item.metadata?.reviewStep !== "check")
		return "this task may have changes that exist only in that checkout";
	if (row.unpushedCommits?.length)
		return "that checkout holds commits that are not on origin/main";
	try {
		// Without optional locks Git writes nothing into the live checkout.
		const [changes, commits, interrupted] = await Promise.all([
			gitOutput(repo, [
				"--no-optional-locks",
				"status",
				"--porcelain",
				"--untracked-files=normal",
			]),
			gitOutput(repo, ["rev-list", "-1", "HEAD", "--not", LANE_MAIN_REF]),
			laneCheckoutInterrupted(repo),
		]);
		if (changes || interrupted)
			return "that checkout holds uncommitted changes";
		if (commits)
			return "that checkout holds commits that are not on origin/main";
	} catch {
		return "Git could not show whether that checkout holds unsaved work";
	}
}

/**
 * Whether a retry may start while a later turn keeps this checkout. A turn
 * of the lapsed run itself is joined where it works. Otherwise only an independent Check with nothing to recover may: its Attempt has
 * ended, so its session can no longer push, and the Check reads the Work
 * again from the start. Anything else waits, and its parent is told why.
 */
export async function isolateLiveCheckout(
	runner: WorkRunner,
	item: DispatchItem,
	row: Receipt,
	live: LiveCheckout,
	executor: string,
): Promise<boolean | "rejoin"> {
	const work = await workToRecover(item, row, live.repo);
	if (
		work &&
		rejoinsLiveTurn(item, row) &&
		row.session!.startsWith(`${executor}:`)
	) {
		delete live.blocked;
		save(runner, row);
		runner.log(
			"later-turn-rejoined",
			item.id,
			`${row.session} still works in ${live.repo}; a new Attempt joins it there`,
		);
		return "rejoin";
	}
	runner.leases.withdrawPush(row);
	if (!work) {
		if (live.blocked) {
			delete live.blocked;
			save(runner, row);
		}
		runner.log(
			"check-retry-isolated",
			item.id,
			`${live.repo} stays with ${live.session}; the retry gets its own checkout`,
		);
		return true;
	}
	const reason = `A later turn of ${live.session} still uses ${live.repo}, and ${work}. Open that T3 thread and let the turn finish, or stop it there; the runner then retries this task by itself.`;
	live.blocked = { reason, retryAt: Date.now() + BLOCKED_RECHECK_MS };
	save(runner, row);
	runner.events.admissionErrors.set(item.id, reason);
	runner.log("retry-blocked-by-later-turn", item.id, reason);
	if (live.blockerPosted) return false;
	try {
		await runner.call([
			"work",
			"comment",
			item.reviewOfWorkItemId ?? item.parentWorkItemId ?? item.id,
			"--idempotency-key",
			`later-turn-blocker:${item.id}:${live.turn.runId}`,
			"--body",
			`Blocked: “${item.title}” (Work ${item.id}) cannot be retried yet. ${reason} The runner does not stop that turn or change its files.`,
		]);
		live.blockerPosted = true;
		save(runner, row);
	} catch (error) {
		runner.log("later-turn-blocker-post-failed", item.id, String(error));
	}
	return false;
}
