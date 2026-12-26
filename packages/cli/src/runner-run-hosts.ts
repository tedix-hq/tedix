import type { WorkRunner } from "./work-runner";
import { reassignRoutedWork } from "./runner-reassignment";
import { operatorUserId } from "./runner-waits";
import type { Receipt } from "./lane-receipts";
import { isolateLiveCheckout } from "./runner-live-checkouts";
import {
	devinStatus,
	t3Availability,
	stopRetainedT3,
} from "./runner-availability";

export function runProviderRouteHost(runner: WorkRunner) {
	return {
		admission: runner.admission,
		archiveEndedRun: runner.recovery.archiveEndedRun,
		get availability() {
			return runner.availability;
		},
		call: runner.call,
		get configuredProbes() {
			return runner.configuredProbes;
		},
		devinStatus: devinStatus.bind(undefined, runner),
		identityApproval: runner.identityApproval.bind(runner),
		get isCoordinated() {
			return runner.isCoordinated;
		},
		leases: runner.leases,
		log: runner.log,
		logSkipped: runner.logSkipped.bind(runner),
		leftToProjectRunner: runner.leftToProjectRunner.bind(runner),
		needsProjectFolder: runner.needsProjectFolder.bind(runner),
		offers: runner.offers,
		get options() {
			return runner.options;
		},
		get organizationPolicy() {
			return runner.organizationPolicy;
		},
		get ownerEnv() {
			return runner.ownerEnv;
		},
		placement: runner.placement,
		get postedChoices() {
			return runner.postedChoices;
		},
		proof: runner.proof,
		reassignRoutedWork: reassignRoutedWork.bind(undefined, runner),
		get releasedAttempts() {
			return runner.releasedAttempts;
		},
		get routedSelections() {
			return runner.routedSelections;
		},
		routing: runner.routing,
		save: runner.save.bind(runner),
		sourceFor: runner.sourceFor.bind(runner),
		t3Availability: t3Availability.bind(undefined, runner),
	};
}

export function runCheckoutHost(runner: WorkRunner) {
	return {
		admission: runner.admission,
		get deps() {
			return runner.deps;
		},
		get directory() {
			return runner.directory;
		},
		log: runner.log,
		offers: runner.offers,
		get options() {
			return runner.options;
		},
		get ownerEnv() {
			return runner.ownerEnv;
		},
		get reportedMissingCheckouts() {
			return runner.reportedMissingCheckouts;
		},
		rules: runner.rules,
		stopRetainedT3: stopRetainedT3.bind(undefined, runner),
		isolateLiveCheckout: isolateLiveCheckout.bind(undefined, runner),
		saveRetained: (row: Receipt) =>
			runner.save(runner.path({ id: row.itemId, version: row.version }), row),
	};
}

export function runAgentLaunchHost(runner: WorkRunner) {
	return {
		admission: runner.admission,
		get budgets() {
			return runner.budgets;
		},
		call: runner.call,
		get deps() {
			return runner.deps;
		},
		get directory() {
			return runner.directory;
		},
		finishPreparation: runner.finishPreparation.bind(runner),
		registerSession: runner.registerSession,
		leases: runner.leases,
		log: runner.log,
		offers: runner.offers,
		get organizationPolicy() {
			return runner.organizationPolicy;
		},
		get ownToolUnavailableSince() {
			return runner.ownToolUnavailableSince;
		},
		set ownToolUnavailableSince(value) {
			runner.ownToolUnavailableSince = value;
		},
		get ownerEnv() {
			return runner.ownerEnv;
		},
		recordLimit: runner.recordLimit.bind(runner),
		recordUnpushedCommits: runner.recordUnpushedCommits.bind(runner),
		save: runner.save.bind(runner),
		saveBudgets: runner.saveBudgets.bind(runner),
		get stopping() {
			return runner.stopping;
		},
		get watchLease() {
			return runner.watchLease;
		},
	};
}

export function runSteeringHost(runner: WorkRunner) {
	return {
		get budgets() {
			return runner.budgets;
		},
		call: runner.call,
		get deps() {
			return runner.deps;
		},
		log: runner.log,
		offers: runner.offers,
		operatorUserId: operatorUserId.bind(undefined, runner),
		get options() {
			return runner.options;
		},
		get organizationPolicy() {
			return runner.organizationPolicy;
		},
		get ownerEnv() {
			return runner.ownerEnv;
		},
		get pollMessages() {
			return runner.pollMessages;
		},
		get reportInspection() {
			return runner.reportInspection;
		},
		get running() {
			return runner.running;
		},
		save: runner.save.bind(runner),
		get sendSteps() {
			return runner.sendSteps;
		},
		get stopping() {
			return runner.stopping;
		},
	};
}

export function runSettlementHost(runner: WorkRunner) {
	return {
		get budgets() {
			return runner.budgets;
		},
		call: runner.call,
		captureIdentityLater: runner.captureIdentityLater.bind(runner),
		get deps() {
			return runner.deps;
		},
		get directory() {
			return runner.directory;
		},
		log: runner.log,
		offers: runner.offers,
		publishForTedi: runner.settlement.publishForTedi.bind(runner.settlement),
		get options() {
			return runner.options;
		},
		get ownerEnv() {
			return runner.ownerEnv;
		},
		get queue() {
			return runner.queue;
		},
		get receipts() {
			return runner.receipts;
		},
		recordTurnRefusal: runner.recordTurnRefusal.bind(runner),
		get releasedAttempts() {
			return runner.releasedAttempts;
		},
		save: runner.save.bind(runner),
		saveBudgets: runner.saveBudgets.bind(runner),
		get stopping() {
			return runner.stopping;
		},
		turnEndRetryDelayMs: runner.recovery.turnEndRetryDelayMs,
	};
}
