import { DEAD_LEASE_STATUSES, record } from "./computer-environment-receipts";
import type {
	AcquisitionWorkAuthority,
	ComputerEnvironment,
} from "./computer-environment-types";
import { workstationPreparationObservation } from "./workstation-provisioning-attempt";

export function validatePersistedLeaseStatus(
	status: Record<string, unknown>,
	leaseId: string,
	preparation: ComputerEnvironment["preparation"],
	work: AcquisitionWorkAuthority | null | undefined,
) {
	const lease = record(status.workstationLease);
	if (work) {
		if (lease.workItemId !== work.workItemId) {
			return {
				ok: false,
				ready: false,
				error: "Selected Computer lease is not owned by this Work Item",
			};
		}
		if (lease.attemptId !== work.attemptId) {
			return {
				ok: false,
				ready: false,
				dependency: "computer_attempt_ownership",
				error:
					"Selected Computer lease has no confirmed Attempt authority for this continuation",
				instruction:
					"Retain the existing lease and acquisition. Reconcile its original Work Attempt before continuing; this call will not rebind or replace it.",
			};
		}
	}

	const fiber = record(status.provisioningFiber);
	if (
		lease.id !== leaseId ||
		!["completed", "error", "aborted"].includes(String(fiber.status)) ||
		status.ready === true
	)
		return;

	const readiness = record(status.readiness);
	if (
		readiness.toolsReady === true &&
		(preparation === "shell" || readiness.repoReady === true)
	)
		return;

	const repoSync = record(status.repoSync);
	// Setup ends normally when a clone fails. The caller reports that failure
	// and offers the shell, which still works on this live lease.
	if (
		preparation === "repository" &&
		readiness.toolsReady === true &&
		isCheckoutFailed(status)
	)
		return;
	const missingRepository =
		fiber.status === "completed" &&
		readiness.toolsReady === true &&
		preparation === "repository" &&
		repoSync.configured === false &&
		repoSync.status === "not_configured";
	return {
		ok: false,
		ready: false,
		dependency: missingRepository
			? "repository_not_configured"
			: "computer_provisioning_ended",
		error: missingRepository
			? "No repository is configured for this Computer"
			: "Computer provisioning ended without confirmed readiness",
		lastObservation: workstationPreparationObservation({
			leaseId,
			source: "persisted_status",
			receipt: status,
			fiber: {
				fiberId: String(fiber.fiberId),
				status: String(fiber.status),
			},
		}),
		instruction: missingRepository
			? "No repository is connected for this tedi, so repository work cannot start. Tell the person in plain words, opening with `Blocked (missing_repository): no repository is connected for this worker yet.` The existing lease is retained; reopening cannot supply missing configuration."
			: "Inspect the retained provisioning failure and resolve its dependency before continuing this acquisition. The existing lease is retained; this call will not replace it.",
	};
}

/** The clone ended in failure on a lease that is still alive. */
export function isCheckoutFailed(status: Record<string, unknown>): boolean {
	const repoSync = record(status.repoSync);
	return (
		repoSync.status === "failed" &&
		repoSync.executionState === "terminal" &&
		!DEAD_LEASE_STATUSES.has(String(record(status.workstationLease).status))
	);
}

export function isLeasePreparationReady(
	status: Record<string, unknown>,
	preparation: ComputerEnvironment["preparation"],
): boolean {
	const readiness = record(status.readiness ?? status.bootstrap);
	return preparation === "shell"
		? readiness.toolsReady === true || status.ready === true
		: readiness.toolsReady === true && readiness.repoReady === true;
}

export function preparedRepositoryStartSha(
	repoSync: Record<string, unknown>,
): string | undefined {
	const startSha = record(repoSync.treePreflight).startSha;
	if (typeof startSha === "string" && /^[0-9a-f]{40}$/.test(startSha))
		return startSha;
}
