import { pollWorkReads } from "./lane-dispatch-gateway";
import { agentTraits } from "./agent-traits";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	executorName,
	policyExecutors,
	type LocalExecutor,
} from "./lane-routing";
import { runnerOnMenu } from "./runner-policy-client";
import { runnersForWork } from "./supervise-runner-schema";
import { hasLandedUnverifiedResult } from "./lane-deferrals";
import type { Receipt } from "./lane-receipts";
import {
	requiredRepository,
	assignedExecutor,
	keepsItsTool,
} from "./lane-dispatch-assignment";
import {
	type PollWorkReads,
	type DispatchItem,
	dispatchReadyRows,
} from "./lane-dispatch-projection";
import { dispatchSkip, HELD_ITEM_RECHECK_MS } from "./lane-dispatch-skips";
import { DEFERRED_RETRY_MS } from "./runner-failover";
import { sessionReturnHold } from "./session-return-hold";
import type { WorkRunner } from "./work-runner";
import { devinStatus } from "./runner-availability";

export { failOver, reassignRoutedWork, wakeRunner } from "./runner-failover";

export async function selectAuto(
	runner: WorkRunner,
	item: DispatchItem,
	previous?: Receipt,
	reads?: PollWorkReads,
): Promise<DispatchItem | null | undefined> {
	if (assignedExecutor(item) !== "any-local") return undefined;
	const pollReads =
		reads ??
		pollWorkReads(
			new Map([[item.id, item]]),
			runner.call,
			(readItem, nextReadiness) =>
				runner.admission.rememberAttemptLimit(readItem, nextReadiness),
		);
	const readiness = await pollReads.readiness(item);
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
	if (readiness.reassignmentWait || readiness.ready !== true) return null;
	if (!runner.isCoordinated || runner.options.executor === "any-local")
		return undefined;
	const scope = runner.options.scope;
	const duties = runnersForWork(
		runner.deps.runners(runner.ownerEnv),
		scope[scope.indexOf("--organization") + 1]!,
		item.projectId ?? "",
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
		const chosen = await runner.placement.chooseTool(
			item,
			previous,
			roomy,
			undefined,
			{ reads: pollReads },
		);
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

/**
 * Whether a running runner would start this Work on that executor: a runner of
 * that executor serves it, or a combined any-local runner covers the Work.
 */
export function runnerServes(
	runner: WorkRunner,
	item: DispatchItem,
	executor: LocalExecutor,
): boolean {
	const own = runner.options.executor;
	if (own === "any-local" || own === executor) return true;
	if (!runner.unavailable.has(executor)) return true;
	const scope = runner.options.scope;
	const organization = scope[scope.indexOf("--organization") + 1]!;
	const workspace = scope[scope.indexOf("--workspace") + 1]!;
	return (
		!!item.projectId &&
		runner.health.some(
			(row) =>
				row.executor === "any-local" &&
				row.running &&
				row.organization === organization &&
				row.workspace === workspace,
		) &&
		runnersForWork(
			runner.deps.runners(runner.ownerEnv),
			organization,
			item.projectId,
			workspace,
			requiredRepository(item) ? runner.options.repo : undefined,
		).some((duty) => duty.executor === "any-local")
	);
}

/** Say on the Work why it does not start, once per revision and executor. */
async function noteUnservedExecutor(
	runner: WorkRunner,
	item: DispatchItem,
	donor: LocalExecutor,
	minutes: number,
) {
	const key = `unserved-note:${item.id}:${item.version}:${donor}`;
	if (Date.now() < (runner.failoverRetryAt.get(key) ?? 0)) return;
	const name = executorName(donor, runner.policy);
	const lead = `No ${name} runner is serving.`;
	const body = `${lead} None has reported health recently, so this Work does not start there. ${
		keepsItsTool(item)
			? `It is kept on ${name} (onlyExecutor or a required executor) and waits for that runner.`
			: `Tedix moves it to a serving tool after ${minutes} minutes. Set metadata.onlyExecutor to keep it on ${name}.`
	}`;
	try {
		// Several runners see the same Work; the first note is enough.
		const { comments } = await runner.call<{
			comments?: { body: string }[];
		}>([
			"work",
			"get",
			item.id,
			"--input",
			'{"detail":"full","view":"comments"}',
		]);
		if (!comments?.some((comment) => comment.body.startsWith(lead)))
			await runner.call(["work", "comment", item.id, "--body", body]);
		runner.failoverRetryAt.set(key, Number.MAX_SAFE_INTEGER);
	} catch (error) {
		runner.failoverRetryAt.set(key, Date.now() + HELD_ITEM_RECHECK_MS);
		runner.log("unserved-note-failed", item.id, String(error));
	}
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
	const roomy = runner.admission.hasToolCapacity(
		executor,
		runner.offers.toolLoad(now),
		now,
	);
	const returning = sessionReturnHold(runner.directory, now);
	for (const [donor, unavailable] of runner.unavailable) {
		const minutes = runner.options.idleTakeoverMinutes ?? 10;
		if (donor === executor) continue;
		const overdue = Date.now() - unavailable.since >= minutes * 60_000;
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
				returning?.items.has(item.id) ||
				runner.leftToProjectRunner(item) ||
				dispatchSkip(
					item,
					[],
					donor,
					true,
					await runner.availableRepository(item),
					runner.options.project,
				) ||
				runnerServes(runner, item, donor)
			)
				continue;
			await noteUnservedExecutor(runner, item, donor, minutes);
			if (!overdue || !roomy || keepsItsTool(item)) continue;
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
				const serving = policyExecutors(runner.policy).filter(
					(candidate) => candidate !== donor,
				);
				if (!(await runner.placement.chooseTool(item, undefined, serving))) {
					runner.failoverRetryAt.set(
						retainedKey,
						Date.now() + HELD_ITEM_RECHECK_MS,
					);
					continue;
				}
				runner.log(
					"reassigned",
					item.id,
					`${donor} moved: no serving runner for at least ${minutes} minutes`,
				);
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
