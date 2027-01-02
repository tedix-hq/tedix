import { existsSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { policyExecutors } from "./lane-routing";
import { readReceipt } from "./lane-receipt-io";
import {
	type DispatchItem,
	dispatchReadyRows,
} from "./lane-dispatch-projection";
import { coordinatorSkip, dispatchSkip } from "./lane-dispatch-skips";
import { REQUEST_READ_ATTEMPTS, requestedRun } from "./lane-dispatch-calls";
import { alive } from "./lane-processes";
import type { WorkRunner } from "./work-runner";
import { tickAdmissionHost } from "./tick-admission-host";
import { admitListedWork } from "./tick-admission";
import { selectAuto } from "./runner-reassignment";
import { startOwnRun } from "./own-runs";

/** How often a runner looks whether a waiting run's step came. */
const RESUME_CHECK_MS = 2_000;

/**
 * Starts this runner's waiting runs as their steps come, until the signal
 * aborts. A pass alone reaches each one only once, and takes minutes.
 */
export async function serveResumeSteps(
	signal: AbortSignal,
	startWaiting: () => Promise<void>,
) {
	while (!signal.aborted) {
		await startWaiting();
		await sleep(RESUME_CHECK_MS, undefined, { signal }).catch(() => {});
	}
}

/** Starts the waiting run whose step came, if one of this runner's did. */
export async function startWaitingRun(runner: WorkRunner): Promise<void> {
	if (runner.admissionClosed) return;
	const guard = runner.deps.machineAdmission;
	// A new runner in a gateway cooldown cannot read health, so it tries none.
	if (!runner.gatewayStateRead && runner.cooldownUntil() > Date.now()) {
		guard.setAsideResumes(runner.directory);
		return;
	}
	const path = guard.resumeTurn(runner.directory);
	if (!path) return;
	const itemId = basename(path).slice(0, 36);
	let unread = false;
	try {
		if (runner.running.has(itemId)) return;
		// Continuing a run can choose its tool too, so it needs the same read.
		unread = !runner.gatewayStateRead;
		if (unread && !(await runner.readGatewayState())) return;
		unread = false;
		const row = existsSync(path) ? readReceipt(path) : undefined;
		// A run whose Attempt is still live continues it; a lapsed or new one
		// goes through admission like a request.
		if (row?.attemptId && ["running", "admitted"].includes(row.phase)) {
			if (!row.pid || !alive(row.pid))
				await requestedRun.run({ direct: true }, () =>
					runner.recovery.recoverOrphan(row),
				);
		} else await startRequestedWork(runner, itemId);
	} catch (error) {
		runner.log("request-deferred", itemId, String(error));
	} finally {
		// Ending an untried turn would drop the run from the waiting list.
		if (unread) guard.setAsideResumes(runner.directory);
		else guard.endResumeTurn(path);
	}
}

/**
 * Starts the Work Item a person asked for in chat when its request arrives,
 * also in the middle of a pass, and without waiting in the call queue. A
 * failed or expired run goes through the normal admission checks for retained Work.
 * On shutdown or update, return false so the request stays in the folder
 * for the replacement runner.
 */
export async function startRequestedWork(
	runner: WorkRunner,
	workItemId: string,
): Promise<boolean> {
	return requestedRun.run({ direct: true }, async () => {
		const leaving = () => {
			if (!runner.admissionClosed) return false;
			runner.log(
				"request-held",
				workItemId,
				"New starts are paused. The request stays for the next runner.",
			);
			return true;
		};
		try {
			if (leaving()) return false;
			const machine = runner.deps.machineAdmission.status();
			if (machine.holdReason) {
				runner.log("scheduler-admission-held", workItemId, machine.holdReason);
				return true;
			}
			// A restarted runner has no agent or runner health yet, so every tool
			// would look served and unavailable. Read both before choosing one.
			await runner.readReceipts();
			if (!runner.gatewayStateRead && !(await runner.readGatewayState())) {
				runner.log(
					"request-skipped",
					workItemId,
					"Runner health and agent availability are not read yet; left to the next pass",
				);
				return true;
			}
			const acceptedProject = await runner.acceptedProject();
			const readTarget = (dispatchReadyOnly: boolean) =>
				runner.call<{ data: DispatchItem[] }>([
					"work",
					"list",
					"--input",
					JSON.stringify({
						// The gateway trims Work reads to a few fields unless asked; routing needs
						// metadata (the dispatch plan pin, tags, run block).
						detail: "full",
						disposition: "accepted",
						...(runner.options.executor === "any-local"
							? {
									executor: [...policyExecutors(runner.policy), "any-local"],
								}
							: {
									executor: runner.isCoordinated
										? [runner.options.executor, "any-local"]
										: runner.options.executor,
								}),
						dispatchReadyOnly,
						projectId: acceptedProject,
						idPrefix: workItemId,
						limit: 1,
						offset: 0,
					}),
				]);
			let page: { data: DispatchItem[] } | undefined;
			// One failed read on a slow gateway must not cost the early start.
			for (let attempt = 1; !page; attempt++) {
				try {
					const read = await readTarget(true);
					if (!dispatchReadyRows(read.data))
						throw new Error("Malformed dispatch page");
					page = read;
				} catch (error) {
					if (leaving()) return false;
					if (attempt === REQUEST_READ_ATTEMPTS) throw error;
					runner.log(
						"request-read-retried",
						workItemId,
						`Read ${attempt} of ${REQUEST_READ_ATTEMPTS} failed: ${String(error)}`,
					);
					await sleep(2_000);
				}
			}
			await runner.readReceipts();
			await runner.offers.refreshToolLoad();
			if (leaving()) return false;
			const item = page.data?.find((row) => row.id === workItemId);
			const { receipts, blockers } = runner.scanReceipts();
			if (blockers.has(workItemId)) return true;
			const record =
				item && existsSync(runner.path(item))
					? readReceipt(runner.path(item))
					: undefined;
			if (
				item &&
				record?.phase === "deferred" &&
				(record.outcome === "expired" || record.outcome === "failed")
			) {
				await runner.routing.refresh();
				if (runner.policy.startupCredits)
					runner.offers.refreshCreditSpend(receipts, Date.now());
				await admitListedWork(tickAdmissionHost(runner), {
					requested: item,
					skips: new Map(),
					observedAt: new Date().toISOString(),
					retained: receipts,
					blockers,
					diskHold: runner.admission.diskHoldReason(),
				});
				return !runner.admissionClosed;
			}
			// A record of a start that failed before any Attempt was asked for
			// protects nothing, so the request starts it again now, as the pass
			// would on reaching it.
			const neverSent =
				record?.phase === "deferred" &&
				record.admissionState === "not_sent" &&
				!record.attemptId &&
				!record.retainedAttemptId &&
				!record.held &&
				!(record.pid && alive(record.pid)) &&
				Date.now() >= (record.recheckAt ?? 0);
			// A malformed page (no data array) means no excluded row, so the
			// request still logs the default skip reason.
			const excludedRows =
				!item && runner.isCoordinated
					? (await readTarget(false).catch(() => undefined))?.data
					: undefined;
			const excluded = Array.isArray(excludedRows)
				? excludedRows.find((row) => row.id === workItemId)
				: undefined;
			const cachedLimit = item && runner.admission.attemptLimitHold(item);
			const skip =
				cachedLimit ??
				(!item
					? (excluded && coordinatorSkip(excluded)) ||
						"Not in this runner's list of accepted Work that is ready to start"
					: runner.running.has(item.id)
						? "Already running here"
						: record && !neverSent
							? "This runner already has a record of this revision"
							: (runner.admission.diskHoldReason() ??
								dispatchSkip(
									item,
									[],
									runner.options.executor,
									runner.isCoordinated,
									await runner.availableRepository(item),
									runner.options.project,
								)));
			if (!item || skip) {
				runner.log(
					"request-skipped",
					workItemId,
					`${skip}; left to the next pass`,
				);
				return true;
			}
			await runner.routing.refresh();
			if (runner.policy.startupCredits)
				runner.offers.refreshCreditSpend(receipts, Date.now());
			if ((await selectAuto(runner, item, record)) !== undefined) return true;
			if ((await runner.placement.chooseTool(item, record)) !== false)
				return true;
			if (leaving()) return false;
			// The pass can start the same item while this request chooses a tool.
			const started = startOwnRun(runner.running, item.id, () => {
				runner.log("requested", item.id, "Started ahead of the pass");
				return runner.admission
					.execute(item, record)
					.catch((error) => runner.log("failed", item.id, String(error)));
			});
			if (!started)
				runner.log(
					"request-skipped",
					item.id,
					"The pass started it while this request chose a tool",
				);
		} catch (error) {
			runner.log(
				"request-deferred",
				workItemId,
				`${String(error)}; left to the next pass`,
			);
			return !runner.admissionClosed;
		}
		return true;
	});
}
