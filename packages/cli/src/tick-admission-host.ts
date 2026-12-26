import { existsSync } from "node:fs";
import type { DispatchItem } from "./lane-dispatch-projection";
import { alive } from "./lane-processes";
import { orphanStopNote, readReceipt } from "./lane-receipt-io";
import type { Receipt, WorkAttempt } from "./lane-receipts";
import { attemptEnded, hasSettledOutcome } from "./lane-retry-state";
import { releaseOwnRun } from "./own-runs";
import { devinStatus, stopRetainedT3 } from "./runner-availability";
import {
	failOver,
	reassignRoutedWork,
	selectAuto,
} from "./runner-reassignment";
import { releaseWaits, requestDelegation } from "./runner-waits";
import type { WorkRunner } from "./work-runner";

export type TickAdmissionHost = ReturnType<typeof tickAdmissionHost>;
export type ObserveAdmissionSkip = (
	item: DispatchItem,
	reason: string,
	retryAt?: string | number | null,
) => void;
export type DeferAdmissionRead = (
	item: DispatchItem,
	event: string,
	error: unknown,
	retryAt?: number,
) => void;

export function tickAdmissionHost(runner: WorkRunner) {
	return {
		log: runner.log,
		logSkipped: runner.logSkipped.bind(runner),
		call: runner.call,
		deps: runner.deps,
		options: runner.options,
		directory: runner.directory,
		events: runner.events,
		admission: runner.admission,
		availability: runner.availability,
		offers: runner.offers,
		placement: runner.placement,
		proof: runner.proof,
		maintenance: runner.maintenance,
		running: runner.running,
		preparing: runner.preparing,
		awaitingCleanup: runner.awaitingCleanup,
		delegated: runner.delegated,
		itemFailureHolds: runner.itemFailureHolds,
		missingSessionReads: runner.missingSessionReads,
		recheckAfter: runner.recheckAfter,
		revisionSkips: runner.revisionSkips,
		settlementChecked: runner.settlementChecked,
		get previousSkips() {
			return runner.previousSkips;
		},
		get coordinatorSample() {
			return runner.coordinatorSample;
		},
		get admissionClosed() {
			return runner.admissionClosed;
		},
		get isCoordinated() {
			return runner.isCoordinated;
		},
		get policy() {
			return runner.policy;
		},
		get stopping() {
			return runner.stopping;
		},
		path: runner.path.bind(runner),
		save: runner.save.bind(runner),
		cooldownUntil: runner.cooldownUntil.bind(runner),
		acceptedProject: runner.acceptedProject.bind(runner),
		availableRepository: runner.availableRepository.bind(runner),
		devinStatus: devinStatus.bind(undefined, runner),
		failOver: failOver.bind(undefined, runner),
		heldRunState: heldRunState.bind(undefined, runner),
		holdFailedItem: runner.holdFailedItem.bind(runner),
		holdRecheck: runner.holdRecheck.bind(runner),
		identityApproval: runner.identityApproval.bind(runner),
		leftToProjectRunner: runner.leftToProjectRunner.bind(runner),
		needsProjectFolder: runner.needsProjectFolder.bind(runner),
		pollRevisionSkip: runner.pollRevisionSkip.bind(runner),
		reassignRoutedWork: reassignRoutedWork.bind(undefined, runner),
		releaseWaits: releaseWaits.bind(undefined, runner),
		requestDelegation: requestDelegation.bind(undefined, runner),
		retrySettlement: runner.recovery.retrySettlement,
		selectAuto: selectAuto.bind(undefined, runner),
	};
}

/**
 * Describes what holds Work in this runner for the pickup skip log, and
 * releases a run whose Attempt ended on the server and whose agent process
 * is gone. On 13 Dec 2026 such entries kept ready Work skipped as "Already
 * preparing or running here" long after their Attempts expired. A released
 * run's receipt is recovered like an orphan, so a fresh Attempt can start.
 */
async function heldRunState(
	runner: WorkRunner,
	itemId: string,
	latest: Receipt | undefined,
): Promise<{ released: boolean; state: string }> {
	const held = (state: string) => ({ released: false, state });
	if (runner.awaitingCleanup.has(itemId))
		return held("waiting for the cleanup of its retained run folder");
	if (runner.preparing.has(itemId) || !latest?.attemptId)
		return held("preparing; no Attempt admitted yet");
	const local = latest.waitingForLanding
		? `Attempt ${latest.attemptId} waiting for landing (push ticket ${latest.waitingForLanding})`
		: `Attempt ${latest.attemptId} ${latest.phase}${latest.outcome ? ` ${latest.outcome}` : ""}`;
	if (latest.pid && alive(latest.pid))
		return held(`${local}, process ${latest.pid} alive`);
	const key = `held:${itemId}:${latest.attemptId}`;
	// The first sighting only starts the clock: a run that is settling its
	// own Attempt gets a full recheck window to finish before any release.
	const due = runner.recheckAfter.get(key);
	if (due === undefined || Date.now() < due) {
		if (due === undefined)
			runner.recheckAfter.set(key, Date.now() + 5 * 60_000);
		return held(local);
	}
	runner.recheckAfter.set(key, Date.now() + 5 * 60_000);
	const history = await runner.call<{
		data: WorkAttempt[];
		nextCursor: string | null;
	}>(["work", "attempts", itemId, "--input", JSON.stringify({ limit: 100 })]);
	const attempt = history.data.find((row) => row.id === latest.attemptId);
	if (!attempt) return held(`${local}; not on the server's first page`);
	const server = `server ${attempt.outcome ?? attempt.runtimeState}${attempt.expiresAt ? `, lease until ${attempt.expiresAt}` : ""}`;
	const listed = runner.running.get(itemId);
	if (!attemptEnded(attempt) || !listed) return held(`${local}; ${server}`);
	const path = runner.path({ id: itemId, version: latest.version });
	const row = existsSync(path) ? readReceipt(path) : undefined;
	if (
		row?.attemptId !== latest.attemptId ||
		hasSettledOutcome(row) ||
		row.pendingCommitProof !== undefined ||
		row.pendingObservation !== undefined ||
		row.completionPending === true ||
		(row.pid && alive(row.pid)) ||
		(row.t3Turn && !(await stopRetainedT3(runner, row)))
	)
		return held(`${local}; ${server}; its run could still be active`);
	runner.log(
		"ended-run-released",
		itemId,
		`${local}; ${server}; no local process. Recovering its receipt so a fresh Attempt can start`,
	);
	if (!row.held && !row.t3Turn?.abandoned)
		row.note = orphanStopNote(row, attempt);
	runner.leases.withdrawPush(row);
	await runner.recovery.recoverOrphan(row, history);
	runner.releasedAttempts.set(row.attemptId, row);
	releaseOwnRun(runner.running, itemId, listed);
	return { released: true, state: `${local}; ${server}` };
}
