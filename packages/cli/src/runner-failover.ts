import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { hasLandedUnverifiedResult } from "./lane-deferrals";
import {
	assignedExecutor,
	isLocalAssignment,
	keepsItsTool,
} from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import { unavailableDetail } from "./lane-dispatch-routing";
import { HELD_ITEM_RECHECK_MS } from "./lane-dispatch-skips";
import { requestLocalDispatch } from "./lane-dispatch-wake";
import type { Receipt } from "./lane-receipts";
import {
	LocalExecutorPaceError,
	policyExecutors,
	type LocalExecutor,
} from "./lane-routing";
import { RunnerIdentityApprovalError } from "./runner-identity-approval-error";
import type { routeLocalWork } from "./scheduler-placement";
import type { WorkRunner } from "./work-runner";

/**
 * How long a tool must be unable to take Work before Work waiting for it
 * moves to the next tool in its routing rule.
 */
const FAILOVER_WAIT_MS = 5 * 60_000;

/** A deferred move with no declared recheck time is revisited after this delay. */
export const DEFERRED_RETRY_MS = 60 * 60_000;

/** A concrete assignment must match the next session's harness at admission. */
export async function reassignRoutedWork(
	runner: WorkRunner,
	item: DispatchItem,
	route: Pick<ReturnType<typeof routeLocalWork>, "executor" | "skipped">,
): Promise<{ reason: string; retryAt?: number } | undefined> {
	const from = LocalExecutorSchema.safeParse(assignedExecutor(item)).data;
	const target = route.executor;
	if (!from || !isLocalAssignment(item, from) || from === target) return;
	if (
		keepsItsTool(item) ||
		laneDispatchModelRequirement(item.metadata?.laneDispatch)
	)
		return {
			reason: `Work is pinned to ${from} and cannot launch on ${target}`,
		};
	const approval = runner.identityApproval(target);
	if (approval) return { reason: approval };
	if (runner.options.executor !== "any-local" && runner.unavailable.has(target))
		return { reason: `${target} has no running runner` };

	const key = `${item.id}:${item.version}:${from}:${target}`;
	const now = Date.now();
	const hold = runner.routedReassignmentHolds.get(key);
	if (hold && now < hold.retryAt) return hold;

	const detail = route.skipped.length
		? unavailableDetail(from, new Error(route.skipped.join("; ")))
		: `Routing selected ${target} under the Work policy`;
	const pending = {
		reason: `Waiting for Work reassignment from ${from} to ${target}`,
		retryAt: now + HELD_ITEM_RECHECK_MS,
	};
	runner.routedReassignmentHolds.set(key, pending);
	const move = await runner.placement.moveIdle(item, target, detail, now);
	if ("reason" in move) {
		pending.reason = move.reason;
		runner.log("reassignment-retained", item.id, pending.reason);
		return pending;
	}
	if (!move.alreadyMoved) {
		runner.log("reassigned", item.id, `${from} to ${target}: ${detail}`);
		await wakeRunner(runner, item, target);
	}
	return {
		reason: `Work reassigned to ${target}; waiting for the updated assignment`,
	};
}

/**
 * Tells the target tool's runner on this machine to check the Work now. It
 * otherwise found reassigned Work only on its own next pass: on 8 Dec 2026
 * the T3 runner admitted Work 8 minutes after any-local reassigned it.
 */
export async function wakeRunner(
	runner: WorkRunner,
	item: DispatchItem,
	executor: LocalExecutor,
) {
	if (executor === runner.options.executor || !item.projectId) return;
	const scope = runner.options.scope;
	const workspace = scope.indexOf("--workspace");
	try {
		const woken = await requestLocalDispatch({
			dispatchersDirectory: dirname(runner.directory),
			duties: runner.deps.runners(runner.ownerEnv),
			organization: scope[scope.indexOf("--organization") + 1]!,
			projectId: item.projectId,
			workspace: workspace < 0 ? undefined : scope[workspace + 1],
			executors: [executor],
			workItemId: item.id,
		});
		if (woken) runner.log("runner-woken", item.id, executor);
	} catch (error) {
		// The target runner still finds the Work on its next pass.
		runner.log("runner-wake-failed", item.id, String(error));
	}
}

/**
 * Waiting Work can be routed elsewhere once this runner's tool has been unavailable for
 * FAILOVER_WAIT_MS: out of credits or at its limit, or failing its start
 * check. Identity approval is a known hold, so ask for a new choice
 * immediately. Running tasks stay. Work marked `metadata.onlyExecutor` (or
 * with a required executor) stays on its tool. The server writes the
 * move and its reason on the item.
 */
export async function failOver(
	runner: WorkRunner,
	item: DispatchItem,
	paused: Error,
) {
	const from = String(assignedExecutor(item));
	const identityApproval = paused instanceof RunnerIdentityApprovalError;
	// Weekly limits are known immediately. Only transient failures need a grace period.
	const paced = paused instanceof LocalExecutorPaceError;
	if (
		(runner.options.executor === "any-local" && !identityApproval && !paced) ||
		!policyExecutors(runner.policy).includes(from as LocalExecutor) ||
		keepsItsTool(item) ||
		laneDispatchModelRequirement(item.metadata?.laneDispatch)
	)
		return;
	const now = Date.now();
	const since =
		identityApproval || paced ? now : (runner.ownToolUnavailableSince ??= now);
	const key = `${item.id}:${item.version}:${identityApproval ? "identity" : paced ? "pace" : "capacity"}`;
	if (
		(!identityApproval && !paced && now - since < FAILOVER_WAIT_MS) ||
		now < (runner.failoverRetryAt.get(key) ?? 0)
	)
		return;
	runner.failoverRetryAt.set(key, now + HELD_ITEM_RECHECK_MS);
	// A kept result on this revision stays with this runner: a person's
	// answer it waits for, a deferral, a landed commit awaiting proof.
	const path = runner.path({ id: item.id, version: item.version });
	if (existsSync(path)) {
		try {
			const receipt = JSON.parse(readFileSync(path, "utf8")) as Receipt;
			if (
				receipt.held ||
				receipt.admissionState === "unknown" ||
				receipt.completionPending ||
				hasLandedUnverifiedResult(receipt) ||
				receipt.pendingCommitProof ||
				receipt.laneResult?.outcome === "waiting_on_user" ||
				receipt.laneResult?.outcome === "deferred"
			) {
				runner.failoverRetryAt.set(key, now + DEFERRED_RETRY_MS);
				return;
			}
		} catch {}
	}
	const eligible = policyExecutors(runner.policy).filter(
		(executor) => paced || executor !== from,
	);
	if (
		(await runner.placement.chooseTool(item, undefined, eligible)) === false &&
		!identityApproval
	)
		await runner.placement.noteAllAtLimits(item);
}
