import { childLaneWorker } from "./lane-child-worker";
import { latestLeaseAttempt, requestedRun } from "./lane-dispatch-calls";
import { createLeaseWatch } from "./lane-leases";
import { alive } from "./lane-processes";
import type { Receipt } from "./lane-receipts";
import type { ServeOptions } from "./lane-serve-options";
import type { RunnerDeps } from "./runner-deps";
import type { RunnerLog } from "./runner-log";

export function createRunnerExecution(
	scope: ServeOptions["scope"],
	ownerEnv: NodeJS.ProcessEnv,
	deps: RunnerDeps,
	overrides: Partial<RunnerDeps>,
) {
	const renewLease = deps.createHeartbeat(scope);
	const latestAttempt = latestLeaseAttempt(
		scope,
		overrides.cli ? { env: ownerEnv, read: overrides.cli } : undefined,
	);
	const worker = overrides.createHeartbeat
		? undefined
		: childLaneWorker(scope, ownerEnv);
	const watchLease = worker
		? worker.watch
		: createLeaseWatch(
				renewLease,
				latestAttempt,
				deps.darkWake,
				overrides.leaseTiming,
			);
	// Steps and inspection answers leave this busy process with the leases.
	const pollMessages = deps.createStepSender(scope);
	const sendSteps =
		worker && !overrides.createStepSender ? worker.sendSteps : pollMessages;
	const reportInspection =
		worker && !overrides.createInspectionReporter
			? worker.reportInspection
			: deps.createInspectionReporter(scope);
	return {
		writeLaneCredential:
			worker && !overrides.writeLaneCredential
				? worker.writeLaneCredential
				: deps.writeLaneCredential,
		renewLease,
		latestAttempt,
		watchLease,
		pollMessages,
		sendSteps,
		reportInspection,
	};
}

/** A spawn can be reported before exec shows the session in argv on a busy
 * host. Without an identity the run could never be stopped as an orphan,
 * so keep reading it briefly. */
export function captureIdentityLater(
	host: {
		deps: Pick<RunnerDeps, "waitForIdentity">;
		log: RunnerLog["log"];
		save: (path: string, receipt: Receipt) => void;
	},
	identityReads: Set<Promise<void>>,
	path: string,
	receipt: Receipt,
	pid: number,
	repo: string,
) {
	const task = host.deps
		.waitForIdentity(pid, receipt.session!, repo)
		.then((identity) => {
			if (receipt.pid !== pid || receipt.processIdentity || !alive(pid)) return;
			receipt.processIdentity = identity;
			if (receipt.processIdentity) host.save(path, receipt);
			else
				host.log(
					"identity-unrecorded",
					receipt.itemId,
					`Process ${pid} never showed its session; it cannot be stopped as an orphan`,
				);
		})
		.finally(() => {
			identityReads.delete(task);
		});
	identityReads.add(task);
}

export function finishPreparation(preparing: Set<string>, itemId: string) {
	preparing.delete(itemId);
	const requested = requestedRun.getStore();
	if (requested) requested.direct = false;
}
