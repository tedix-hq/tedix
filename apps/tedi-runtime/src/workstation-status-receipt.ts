/** Project duplicated persistence envelopes out of model-facing readiness polls.
 * The adapter and canonical persistence retain their full state. Never derive
 * readiness here: false, null, errors and recovery instructions pass unchanged.
 */
import { asRecord } from "@tedix/api-contract/utils/is-record";

export function compactWorkstationStatusReceipt(
	value: Record<string, unknown>,
): Record<string, unknown> {
	const { workstation, workstationLease, ...receipt } = value;
	const persistedWorkstation = asRecord(workstation);
	const lease = asRecord(workstationLease);
	if (persistedWorkstation) {
		receipt.workstation = pick(persistedWorkstation, [
			"id",
			"status",
			"profileId",
			"organizationId",
			"rootPath",
		]);
	}
	if (lease) {
		receipt.workstationLease = pick(lease, [
			"id",
			"workstationId",
			"profileId",
			"organizationId",
			"workItemId",
			"attemptId",
			"kernelRunId",
			"traceBundleId",
			"status",
			"expiresAt",
			"releasedAt",
			"capabilities",
			"adapters",
		]);
	}
	return receipt;
}

function pick(value: Record<string, unknown>, keys: string[]) {
	return Object.fromEntries(
		keys
			.filter((key) => value[key] !== undefined)
			.map((key) => [key, value[key]]),
	);
}
