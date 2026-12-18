import { pollWorkReads } from "./lane-dispatch-gateway";
import { agentTraits } from "./agent-traits";
import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { requestLocalDispatch } from "./lane-dispatch-wake";
import { policyExecutors, type LocalExecutor } from "./lane-routing";
import { routeLocalWork } from "./scheduler-placement";
import { runnerOnMenu } from "./runner-policy-client";
import { runnersForWork } from "./supervise-runner-records";
import { hasLandedUnverifiedResult } from "./lane-deferrals";
import type { Receipt } from "./lane-receipts";
import {
	requiredRepository,
	assignedExecutor,
	isLocalAssignment,
	keepsItsTool,
} from "./lane-dispatch-assignment";
import {
	type PollWorkReads,
	type DispatchItem,
	dispatchReadyRows,
} from "./lane-dispatch-projection";
import { unavailableDetail } from "./lane-dispatch-routing";
import { dispatchSkip, HELD_ITEM_RECHECK_MS } from "./lane-dispatch-skips";
import { RunnerIdentityApprovalError } from "./runner-identity-approval-error";
import type { WorkRunner } from "./work-runner";
import { devinStatus } from "./runner-availability";

/**
 * How long a tool must be unable to take Work before Work waiting for it
 * moves to the next tool in its routing rule.
 */
const FAILOVER_WAIT_MS = 5 * 60_000;

/** A deferred move with no declared recheck time is revisited after this delay. */
const DEFERRED_RETRY_MS = 60 * 60_000;

export async function selectAuto(
	runner: WorkRunner,
	item: DispatchItem,
	previous?: Receipt,
	reads?: PollWorkReads,
): Promise<DispatchItem | null | undefined> {
	if (assignedExecutor(item) !== "any-local") return undefined;
	const readiness = await (
		reads ??
		pollWorkReads(
			new Map([[item.id, item]]),
			runner.call,
			(readItem, nextReadiness) =>
				runner.admission.rememberAttemptLimit(readItem, nextReadiness),
		)
	).readiness(item);
	const purpose = readiness.gates?.find(
		(gate) => gate.gate === "purpose" && gate.evaluation === "failed",
	);
	if (purpose) {
		runner.save(runner.path(item), {
			...previous,
			itemId: item.id,
			version: item.version,
			phase: "deferred",
			admissionState: previous?.admissionState ?? "not_sent",
			held: true,
			note: purpose.detail,
		});
		runner.log(
			"auto-selection-purpose-blocked",
			item.id,
			`Work version ${item.version}: ${purpose.detail}`,
		);
		return null;
	}
	if (
		readiness.reassignmentWait ||
		readiness.state === "evaluation_required" ||
		readiness.state === "already_running"
	)
		return null;
	if (!runner.isCoordinated || runner.options.executor === "any-local")
		return undefined;
	const scope = runner.options.scope;
	const duties = runnersForWork(
		runner.deps.runners(runner.ownerEnv),
		scope[scope.indexOf("--organization") + 1]!,
		item.projectId!,
		scope[scope.indexOf("--workspace") + 1]!,
		requiredRepository(item) ? runner.options.repo : undefined,
	);
	const usable = duties.filter(
		(duty) =>
			(duty.coordinated ||
				runner.organizationPolicy?.policy.coordinated === true) &&
			runnerOnMenu(duty, runner.organizationPolicy) &&
			duty.executor !== "any-local" &&
			!runner.unavailable.has(duty.executor) &&
			resolve(duty.repo) === resolve(runner.options.repo),
	);
	const eligible = usable.map((duty) => duty.executor as LocalExecutor);
	if (!eligible.includes(runner.options.executor)) return null;
	try {
		await Promise.all(
			eligible.map(async (executor) => {
				const available = runner.availability[executor];
				if (!available) return;
				runner.availability[executor] = await runner.offers.checkPreflight(
					executor,
					available,
				);
				if (agentTraits(executor).requiresSandboxStatusCheck) {
					const status = await devinStatus(runner);
					if (!status.available)
						runner.availability[executor] = {
							available: false,
							reason: status.reason,
						};
				}
			}),
		);
		const now = Date.now();
		const load = runner.offers.toolLoad(now);
		const roomy = eligible.filter((executor) =>
			runner.admission.hasToolCapacity(executor, load, now),
		);
		if (!roomy.length) {
			runner.log(
				"auto-selection-waiting",
				item.id,
				"No eligible harness has capacity; Auto stays unassigned until capacity returns",
			);
			return null;
		}
		// Elect one runner to ask; it can offer every eligible runner.
		// The Work revision fences competing assignments across machines.
		if ([...roomy].sort()[0] !== runner.options.executor) return null;
		const chosen = await runner.placement.chooseTool(item, previous, roomy);
		return chosen || null;
	} catch (error) {
		const message = String(error).slice(0, 1800);
		const count =
			previous?.preparationFailure?.message === message
				? previous.preparationFailure.count + 1
				: 1;
		const retryAt =
			Date.now() + Math.min(60 * 60_000, 60_000 * 2 ** Math.min(count - 1, 6));
		runner.save(runner.path(item), {
			...previous,
			itemId: item.id,
			version: item.version,
			phase: "deferred",
			admissionState: previous?.admissionState ?? "not_sent",
			note: message,
			preparationFailure: { message, count, retryAt },
		});
		runner.log(
			"auto-selection-deferred",
			item.id,
			`Retry after ${new Date(retryAt).toISOString()}: ${message}`,
		);
	}
	return null;
}

export async function takeIdleWork(runner: WorkRunner) {
	const executor = runner.options.executor;
	if (
		executor === "any-local" ||
		runner.identityApproval(executor) ||
		runner.stopping ||
		Date.now() - runner.takeoverCheckedAt < 60_000
	)
		return;
	const now = Date.now();
	runner.takeoverCheckedAt = now;
	if (
		!runner.admission.hasToolCapacity(
			executor,
			runner.offers.toolLoad(now),
			now,
		)
	)
		return;
	for (const [donor, unavailable] of runner.unavailable) {
		const minutes = runner.options.idleTakeoverMinutes ?? 15;
		if (donor === executor || Date.now() - unavailable.since < minutes * 60_000)
			continue;
		const acceptedProject = await runner.acceptedProject();
		const page = await runner.call<{
			data: DispatchItem[];
			pagination: { hasMore: boolean };
		}>([
			"work",
			"list",
			"--input",
			JSON.stringify({
				// The gateway trims Work reads to a few fields unless asked; routing needs
				// metadata (the dispatch plan pin, tags, run block).
				detail: "full",
				disposition: "accepted",
				executor: donor,
				dispatchReadyOnly: true,
				projectId: acceptedProject,
				limit: 25,
				offset: runner.takeoverOffset.get(donor) ?? 0,
			}),
		]);
		if (
			!dispatchReadyRows(page.data) ||
			typeof page.pagination?.hasMore !== "boolean"
		)
			throw new Error("Malformed reassignment page");
		runner.takeoverOffset.set(
			donor,
			page.pagination.hasMore && page.data.length
				? (runner.takeoverOffset.get(donor) ?? 0) + page.data.length
				: 0,
		);
		for (const item of page.data) {
			if (
				dispatchSkip(
					item,
					[],
					donor,
					true,
					await runner.availableRepository(item),
					runner.options.project,
				)
			)
				continue;
			// Work the server refused to move stays refused for this revision;
			// asking again each minute only floods the log and hides other Work.
			const retainedKey = `takeover:${item.id}:${item.version}:${donor}`;
			if (Date.now() < (runner.failoverRetryAt.get(retainedKey) ?? 0)) continue;
			try {
				const donorLanes = runner.health.filter(
					(row) =>
						row.executor === donor &&
						runner.options.scope.includes(row.workspace) &&
						runner.options.scope.includes(row.organization),
				);
				if (
					donorLanes.some((lane) => {
						const path = join(
							dirname(runner.directory),
							lane.lane,
							`${item.id}-${item.version}.json`,
						);
						if (!existsSync(path)) return false;
						const receipt = JSON.parse(readFileSync(path, "utf8")) as Receipt;
						return (
							receipt.held ||
							receipt.admissionState === "unknown" ||
							receipt.completionPending ||
							hasLandedUnverifiedResult(receipt) ||
							receipt.pendingCommitProof ||
							receipt.laneResult?.outcome === "waiting_on_user" ||
							receipt.laneResult?.outcome === "deferred" ||
							(receipt.repo && existsSync(receipt.repo))
						);
					})
				)
					continue;
				if (!(await runner.placement.chooseTool(item, undefined, [executor]))) {
					runner.failoverRetryAt.set(
						retainedKey,
						Date.now() + HELD_ITEM_RECHECK_MS,
					);
					continue;
				}
				runner.log(
					"reassigned",
					item.id,
					`${donor} to ${executor}: ${unavailable.reason} for at least ${minutes} minutes`,
				);
				return;
			} catch (error) {
				// Work that must stay on its assigned tool stays so for this
				// revision; only a changed revision can make it eligible. Other
				// refusals (held, changed, waiting) are temporary.
				runner.failoverRetryAt.set(
					retainedKey,
					/requires its assigned executor/.test(String(error))
						? Number.MAX_SAFE_INTEGER
						: Date.now() + DEFERRED_RETRY_MS,
				);
				runner.log("reassignment-retained", item.id, String(error));
			}
		}
	}
}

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
	if (
		(runner.options.executor === "any-local" && !identityApproval) ||
		!policyExecutors(runner.policy).includes(from as LocalExecutor) ||
		keepsItsTool(item) ||
		laneDispatchModelRequirement(item.metadata?.laneDispatch)
	)
		return;
	const now = Date.now();
	const since = identityApproval
		? now
		: (runner.ownToolUnavailableSince ??= now);
	const key = `${item.id}:${item.version}:${identityApproval ? "identity" : "capacity"}`;
	if (
		(!identityApproval && now - since < FAILOVER_WAIT_MS) ||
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
		(executor) => executor !== from,
	);
	if (
		(await runner.placement.chooseTool(item, undefined, eligible)) === false &&
		!identityApproval
	)
		await runner.placement.noteAllAtLimits(item);
}
