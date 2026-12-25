import { agentTraits } from "./agent-traits";
import { servePreemption } from "./lane-preemption";
import { policyExecutors } from "./lane-routing";
import { recordDispatcherSkips } from "./dispatcher-health-record";
import { type DispatcherSkipObservation } from "./dispatcher-health-source";
import {
	assignedExecutor,
	proposedAcceptance,
} from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import { readGatewayState } from "./tick-gateway-reads";
import { takeOverRetainedRuns } from "./tick-takeover";
import { admitListedWork } from "./tick-admission";
import { tickAdmissionHost } from "./tick-admission-host";
import { deliverRetainedRecords, retryLiveSettlements } from "./tick-delivery";
import type { WorkRunner } from "./work-runner";
import { takeIdleWork } from "./runner-reassignment";
import { recordHold, recordNotBefore } from "./runner-waits";
import {
	devinStatus,
	t3Availability,
	stopRetainedT3,
} from "./runner-availability";
import { watchLiveCheckouts } from "./runner-live-checkouts";
import { holdForLogin, resumeIdentityApprovals } from "./runner-login";
import { preflightRunnerStorage } from "./runner-storage-preflight";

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
		call: runner.call,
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
		watchLiveCheckouts: watchLiveCheckouts.bind(undefined, runner),
		stopForResume: runner.recovery.stopForResume,
		reconcileOpenCodeTerminalEvidence:
			runner.recovery.reconcileOpenCodeTerminalEvidence,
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
	await runner.readReceipts();
	await runner.leases.bridgeLeftLeases();
	if (await holdForLogin(runner)) return;
	if (!(await readGatewayState(tickGatewayHost(runner)))) return;
	const storage = await preflightRunnerStorage(
		runner.directory,
		runner.ownerEnv,
		runner.deps.freeDiskBytes,
	);
	if (storage && !storage.skipped)
		runner.log(
			"storage-preflight",
			undefined,
			`${storage.dependencyCachePruned} cache entries pruned; available bytes ${storage.freeBefore} -> ${storage.freeAfter}${storage.errors.length ? `; ${storage.errors.join("; ")}` : ""}`,
		);
	await runner.offers.refreshToolLoad();
	const { retained, blockers, diskHold } = await takeOverRetainedRuns(
		tickTakeoverHost(runner),
	);
	// Finished runs settle before new Work is admitted.
	await retryLiveSettlements(tickDeliveryHost(runner), retained);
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
