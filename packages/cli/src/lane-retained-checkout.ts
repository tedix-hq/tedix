import { isRecord } from "@tedix/api-contract/utils/is-record";
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { leaseMayBeLive } from "./lane-dispatch-attempts";
import { alive } from "./lane-processes";
import { readLaneReceipts } from "./lane-receipt-io";
import { type Receipt, sendsCommitBack } from "./lane-receipts";
import {
	retainsInterruptedWork,
	retryableCheckoutOutcome,
} from "./lane-retry-state";

/**
 * What a new try of the same Work revision keeps from the receipt it
 * replaces: the checkout an earlier run left and the commits in it that are
 * not on `origin/main`. A try can end before it gets a checkout of its own (a
 * hold, a refused admission, a failed read); the receipt it saved then named
 * no checkout, so finished commits stayed in a folder no later run was told
 * about.
 */
export function retainedCheckout(
	directory: string,
	candidate: { id: string; version: number },
	previous?: Receipt,
	hasRepository = (repo: string) => existsSync(join(repo, ".git")),
): Pick<
	Receipt,
	| "repo"
	| "baseCommit"
	| "unpushedCommits"
	| "unpushedCommented"
	| "unpushedReason"
	| "retainedAttemptId"
> {
	if (
		previous?.itemId !== candidate.id ||
		previous.version !== candidate.version ||
		!previous.repo ||
		!resolve(previous.repo).startsWith(resolve(directory, "runs") + sep) ||
		!existsSync(previous.repo) ||
		(!previous.repoFree && !hasRepository(previous.repo))
	)
		return {};
	return {
		repo: previous.repo,
		baseCommit: previous.baseCommit,
		unpushedCommits: previous.unpushedCommits,
		unpushedCommented: previous.unpushedCommented,
		unpushedReason: previous.unpushedReason,
		retainedAttemptId: previous.attemptId ?? previous.retainedAttemptId,
	};
}

/**
 * Records why a finished run left commits off origin/main, in the run's own
 * words, and returns the line its settlement note starts with. Commits the
 * settlement proved landed no longer count.
 */
export function recordUnlandedCommits(receipt: Receipt): string {
	const landed = new Set(receipt.commits ?? []);
	const commits = (receipt.unpushedCommits ?? []).filter(
		(sha) => !landed.has(sha),
	);
	if (!receipt.repo || !commits.length) {
		delete receipt.unpushedReason;
		return "";
	}
	const result = receipt.laneResult;
	const reason =
		(receipt.tediCommit?.state === "needs_review"
			? receipt.tediCommit.reason
			: undefined) ??
		(sendsCommitBack(receipt)
			? "The review sent the change back, so it was not published."
			: undefined) ??
		receipt.missingResultPushRefusal ??
		(result?.outcome === "incomplete"
			? result.remaining
			: result?.outcome === "deferred"
				? result.reason
				: result?.outcome === "landed_unverified"
					? result.unverified
					: receipt.outcome === "expired"
						? "The runner lost contact before it pushed."
						: "The run ended without saying why.");
	receipt.unpushedReason = /[.!?]$/.test(reason) ? reason : `${reason}.`;
	return `Unlanded: ${commits.length} commit${commits.length === 1 ? " is" : "s are"} not on origin/main (${commits.slice(0, 5).join(", ")}${commits.length > 5 ? ` and ${commits.length - 5} more` : ""}), kept in ${receipt.repo}. Reason: ${receipt.unpushedReason}\n`;
}

export function retainedLaneWorktree(
	directory: string,
	itemId: string,
	history: Array<{
		id: string;
		outcome: string | null;
		expiresAt?: string | null;
		externalSessionKey?: string | null;
		metadata?: Record<string, unknown> | null;
	}>,
	onMissing?: (repo: string, attemptId: string, sourceRepo?: string) => void,
	hasRepository = (repo: string) => existsSync(join(repo, ".git")),
) {
	// A rejected Attempt is a run that ended incomplete (its push refused, a
	// write denied): its checkout and session hold that work for the retry.
	const reusable = new Set(
		history
			.filter(
				(row) =>
					retryableCheckoutOutcome(row.outcome) ||
					(row.outcome === "cancelled" && isRecord(row.metadata?.approvalWait)),
			)
			.map((row) => row.id),
	);
	const elapsed = new Map(
		history
			.filter((row) => !row.outcome && !leaseMayBeLive(row))
			.map((row) => [row.id, row.externalSessionKey]),
	);
	const { receipts, invalid } = readLaneReceipts(directory, undefined, itemId);
	const blocker = invalid.find((row) => row.workItemIds.includes(itemId));
	if (blocker) throw new Error(blocker.reason);
	const previous = receipts
		.filter((row) => {
			const attemptId = row.attemptId ?? row.retainedAttemptId;
			if (
				row.itemId !== itemId ||
				!attemptId ||
				(!reusable.has(attemptId) &&
					!(
						retainsInterruptedWork(row) &&
						elapsed.get(attemptId) === row.session
					)) ||
				!row.repo?.startsWith(join(directory, "runs") + sep)
			)
				return false;
			if (
				!existsSync(row.repo) ||
				(!row.repoFree && !hasRepository(row.repo))
			) {
				onMissing?.(row.repo, attemptId, row.sourceRepo);
				return false;
			}
			return true;
		})
		.sort((a, b) => b.version - a.version)[0];
	if (previous?.pid && alive(previous.pid))
		throw new Error(
			"The previous lane process group is still alive; its worktree cannot be reused",
		);
	return previous;
}
