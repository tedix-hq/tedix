import { agentTraits } from "./agent-traits";
import { servePreemption } from "./lane-preemption";
import { existsSync } from "node:fs";
import { policyExecutors } from "./lane-routing";
import { recordDispatcherSkips } from "./dispatcher-health-record";
import { type DispatcherSkipObservation } from "./dispatcher-health-source";
import { readReceipt, orphanStopNote } from "./lane-receipt-io";
import type { WorkAttempt, Receipt } from "./lane-receipts";
import { hasSettledOutcome, attemptEnded } from "./lane-retry-state";
import {
	assignedExecutor,
	proposedAcceptance,
} from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import { alive } from "./lane-processes";
import { readGatewayState } from "./tick-gateway-reads";
import { takeOverRetainedRuns } from "./tick-takeover";
import { admitListedWork } from "./tick-admission";
import { deliverRetainedRecords } from "./tick-delivery";
import type { WorkRunner } from "./work-runner";
import {
	selectAuto,
	takeIdleWork,
	reassignRoutedWork,
	failOver,
} from "./runner-reassignment";
import {
	releaseWaits,
	recordHold,
	recordNotBefore,
	requestDelegation,
} from "./runner-waits";
import {
	devinStatus,
	t3Availability,
	stopRetainedT3,
} from "./runner-availability";
import { holdForLogin, resumeIdentityApprovals } from "./runner-login";

export async function runDispatchPass(runner: WorkRunner) {
	if (runner.admissionClosed) return;
	runner.ticking = true;
	runner.rules.beginPass();
	runner.notePassProgress();
	const skips = new Map<string, DispatcherSkipObservation>();
	const observedAt = new Date().toISOString();
	let sampled = false;
	try {
		sampled = (await runTick(runner, skips, observedAt)) === true;
	} catch (error) {
		runner.events.admissionErrors.set("runner", String(error));
		throw error;
	} finally {
		runner.ticking = false;
		runner.events.finishPass(sampled && !runner.preparing.size);
		runner.previousSkips = sampled ? skips : new Map();
		recordDispatcherSkips(
			runner.directory,
			observedAt,
			runner.previousSkips.values(),
		);
	}
}

export function tickGatewayHost(runner: WorkRunner) {
	return {
		log: runner.log,
		deps: runner.deps,
		options: runner.options,
		directory: runner.directory,
		ownerEnv: runner.ownerEnv,
		events: runner.events,
		rules: runner.rules,
		routing: runner.routing,
		offers: runner.offers,
		availability: runner.availability,
		slowProbes: runner.slowProbes,
		configuredProbes: runner.configuredProbes,
		get budgets() {
			return runner.budgets;
		},
		get policy() {
			return runner.policy;
		},
		get health() {
			return runner.health;
		},
		set health(value) {
			runner.health = value;
		},
		get healthCheckedAt() {
			return runner.healthCheckedAt;
		},
		set healthCheckedAt(value) {
			runner.healthCheckedAt = value;
		},
		get unavailable() {
			return runner.unavailable;
		},
		set unavailable(value) {
			runner.unavailable = value;
		},
		get peerIdentityApprovals() {
			return runner.peerIdentityApprovals;
		},
		set peerIdentityApprovals(value) {
			runner.peerIdentityApprovals = value;
		},
		cooldownUntil: runner.cooldownUntil.bind(runner),
		resumeIdentityApprovals: resumeIdentityApprovals.bind(undefined, runner),
		devinStatus: devinStatus.bind(undefined, runner),
		t3Availability: t3Availability.bind(undefined, runner),
		saveBudgets: runner.saveBudgets.bind(runner),
	};
}

export function tickTakeoverHost(runner: WorkRunner) {
	return {
		log: runner.log,
		call: runner.call,
		admission: runner.admission,
		leases: runner.leases,
		availability: runner.availability,
		get budgets() {
			return runner.budgets;
		},
		directory: runner.directory,
		ownerEnv: runner.ownerEnv,
		get policy() {
			return runner.policy;
		},
		offers: runner.offers,
		attemptQuota: runner.attemptQuota,
		preparing: runner.preparing,
		running: runner.running,
		recheckAfter: runner.recheckAfter,
		releasedAttempts: runner.releasedAttempts,
		settlementChecked: runner.settlementChecked,
		settlement: runner.settlement,
		get stopping() {
			return runner.stopping;
		},
		path: runner.path.bind(runner),
		save: runner.save.bind(runner),
		holdRecheck: runner.holdRecheck.bind(runner),
		scanReceipts: runner.scanReceipts.bind(runner),
		recordUnpushedCommits: runner.recordUnpushedCommits.bind(runner),
		recoverOrphan: runner.recovery.recoverOrphan,
		recoverPendingTurnEnd: runner.recovery.recoverPendingTurnEnd,
		resumeAfterRestart: runner.recovery.resumeAfterRestart,
		stopRetainedT3: stopRetainedT3.bind(undefined, runner),
		stopForResume: runner.recovery.stopForResume,
		reconcileOpenCodeTerminalEvidence:
			runner.recovery.reconcileOpenCodeTerminalEvidence,
	};
}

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
		needsProjectFolder: runner.needsProjectFolder.bind(runner),
		pollRevisionSkip: runner.pollRevisionSkip.bind(runner),
		reassignRoutedWork: reassignRoutedWork.bind(undefined, runner),
		releaseWaits: releaseWaits.bind(undefined, runner),
		requestDelegation: requestDelegation.bind(undefined, runner),
		retrySettlement: runner.recovery.retrySettlement,
		selectAuto: selectAuto.bind(undefined, runner),
	};
}

export function tickDeliveryHost(runner: WorkRunner) {
	return {
		log: runner.log,
		call: runner.call,
		options: runner.options,
		directory: runner.directory,
		events: runner.events,
		maintenance: runner.maintenance,
		running: runner.running,
		preparing: runner.preparing,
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
		get coordinatorSample() {
			return runner.coordinatorSample;
		},
		set coordinatorSample(value) {
			runner.coordinatorSample = value;
		},
		get proposalsSweptAt() {
			return runner.proposalsSweptAt;
		},
		set proposalsSweptAt(value) {
			runner.proposalsSweptAt = value;
		},
		get reconciliationCursor() {
			return runner.reconciliationCursor;
		},
		set reconciliationCursor(value) {
			runner.reconciliationCursor = value;
		},
		acceptedProject: runner.acceptedProject.bind(runner),
		availableRepository: runner.availableRepository.bind(runner),
		acceptProposedWork: acceptProposedWork.bind(undefined, runner),
		reconcileRetained: runner.recovery.reconcileRetained,
		recordHold: recordHold.bind(undefined, runner),
		recordNotBefore: recordNotBefore.bind(undefined, runner),
		takeIdleWork: takeIdleWork.bind(undefined, runner),
	};
}

async function runTick(
	runner: WorkRunner,
	skips: Map<string, DispatcherSkipObservation>,
	observedAt: string,
) {
	if (runner.stopping || (await runner.deps.darkWake())) {
		runner.log("deferred", undefined, "Stopping or macOS dark wake");
		return;
	}
	await runner.leases.bridgeLeftLeases();
	if (await holdForLogin(runner)) return;
	if (!(await readGatewayState(tickGatewayHost(runner)))) return;
	const { retained, blockers, diskHold } = await takeOverRetainedRuns(
		tickTakeoverHost(runner),
	);
	// Paused runs take freed slots back before new Work is admitted.
	await servePreemption(runner);
	const { admissionPause, healthSource, preflightFailed } =
		await admitListedWork(tickAdmissionHost(runner), {
			skips,
			observedAt,
			retained,
			blockers,
			diskHold,
		});
	await deliverRetainedRecords(tickDeliveryHost(runner), {
		skips,
		observedAt,
		retained,
		blockers,
		admissionPause,
		healthSource,
		preflightFailed,
	});
	return true;
}

/**
 * Proposed Work in the pinned project that a shift assigned to this executor
 * and gave a `## Done when` section is accepted with that text as its
 * contract, under the dispatcher's own login. Acceptance stays separate from
 * admission: the accepted item is picked up by a later page like any other.
 */
async function acceptProposedWork(runner: WorkRunner) {
	const page = await runner.call<{ data: DispatchItem[] }>([
		"work",
		"list",
		"--input",
		JSON.stringify({
			// The gateway trims Work reads to a few fields unless asked; routing needs
			// metadata (the dispatch plan pin, tags, run block).
			detail: "full",
			disposition: "proposed",
			...(runner.options.executor === "any-local"
				? { executor: policyExecutors(runner.policy) }
				: { executor: runner.options.executor }),
			projectId: runner.options.project,
			limit: 25,
			offset: 0,
		}),
	]);
	for (const item of Array.isArray(page.data) ? page.data : []) {
		if (runner.stopping) break;
		const assigned = assignedExecutor(item);
		if (
			typeof assigned === "string" &&
			agentTraits(assigned).probeKind === "remote-workspace" &&
			!runner.offers.tediStatus().available
		)
			continue;
		const done = proposedAcceptance(item, runner.options.executor);
		if (!done) continue;
		try {
			await runner.call(["work", "accept", item.id, "--done-when", done]);
			runner.log("accepted", item.id, "Shift-assigned proposal accepted");
		} catch (error) {
			runner.log("accept-failed", item.id, String(error));
		}
	}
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
	if (!attemptEnded(attempt) || !runner.running.has(itemId))
		return held(`${local}; ${server}`);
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
	if (!row.held && !row.t3Turn?.abandoned) row.note = orphanStopNote(row);
	runner.leases.withdrawPush(row);
	await runner.recovery.recoverOrphan(row, history);
	runner.releasedAttempts.set(row.attemptId, row);
	runner.running.delete(itemId);
	return { released: true, state: `${local}; ${server}` };
}
