import {
	WorkstationLeaseSchema,
	WorkstationSchema,
} from "@tedix/api-contract/schemas/workstation";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	readWorkstationStatusAdapter,
	releaseWorkstationAdapter,
	requestWorkstationAdapter,
	type WorkstationEnv,
} from "./workstation";
import type {
	WorkstationIdentity,
	WorkstationReleaseInput,
	WorkstationRequestInput,
	WorkstationStatusInput,
} from "./workstation-inputs";
import { compactWorkstationStatusReceipt } from "./workstation-status-receipt";

// open_computer persists a provisioning receipt before the Agent runtime
// starts the cold wake in a durable fiber. This timeout only bounds that quick
// receipt; the Computer controller checks readiness before dispatch.
const DEFAULT_REQUEST_WORKSTATION_TIMEOUT_MS = 30_000;

export async function requestWorkstation(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationRequestInput = {},
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	const payload = await requestWorkstationAdapter(
		env,
		identity,
		{
			attemptId: input.attemptId,
			executionId: input.executionId,
			preparation: input.preparation,
			kernelRunId: input.kernelRunId,
			reason:
				input.reason || input.objective || "isolate-requested workstation",
			setupPlan: input.setupPlan,
			workItemId: input.workItemId,
		},
		{
			timeoutMs:
				options.timeoutMs ??
				input.timeoutMs ??
				DEFAULT_REQUEST_WORKSTATION_TIMEOUT_MS,
		},
	);
	const record = asRecord(payload) ?? {};
	// A failed transport or persistence response is evidence, not an acquisition.
	if (record.ok === false) return payload;
	const workstation = WorkstationSchema.safeParse(record.workstation);
	const lease = WorkstationLeaseSchema.safeParse(record.workstationLease);
	if (
		record.ok !== true ||
		record.accepted !== true ||
		asRecord(record.workstationPersistence)?.status !== "persisted" ||
		!workstation.success ||
		!lease.success ||
		!workstation.data.id.trim() ||
		!lease.data.id.trim() ||
		lease.data.workstationId !== workstation.data.id ||
		lease.data.profileId !== workstation.data.profileId ||
		lease.data.organizationId !== workstation.data.organizationId ||
		lease.data.organizationId !== (identity.orgId ?? null) ||
		(input.workItemId !== undefined &&
			lease.data.workItemId !== input.workItemId) ||
		(input.kernelRunId !== undefined &&
			lease.data.kernelRunId !== input.kernelRunId) ||
		(input.executionId !== undefined &&
			lease.data.metadata.executionId !== input.executionId) ||
		!workstation.data.seats.some(
			(seat) => seat.role === "lead" && seat.tediId === identity.tediId,
		) ||
		!lease.data.participants.some(
			(participant) =>
				participant.tediId === identity.tediId &&
				participant.role === "lead" &&
				participant.status === "active" &&
				participant.leftAt === null &&
				participant.leaseId === lease.data.id &&
				participant.organizationId === lease.data.organizationId,
		) ||
		(record.leaseId !== undefined && record.leaseId !== lease.data.id) ||
		(record.workstationId !== undefined &&
			record.workstationId !== workstation.data.id)
	)
		return {
			ok: false,
			accepted: false,
			error:
				"Workstation provision response did not confirm a canonical persisted lease; outcome is unknown. Do not reprovision.",
			body: payload,
		};
	// Preserve server-issued participants, sessions, status and diagnostics. Local
	// request fields cannot manufacture a lease or grant additional seats.
	return {
		...record,
		leaseId: lease.data.id,
		profileId: lease.data.profileId,
		workstationId: workstation.data.id,
	};
}

export async function readWorkstationStatus(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationStatusInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	const payload = await readWorkstationStatusAdapter(
		env,
		identity,
		input,
		options,
	);
	const record = asRecord(payload) ?? {};
	const workstation = asRecord(record.workstation) ?? {};
	const lease = asRecord(record.workstationLease) ?? {};
	return {
		...compactWorkstationStatusReceipt(record),
		leaseId: typeof lease.id === "string" ? lease.id : input.leaseId,
		workstationId:
			typeof workstation.id === "string" ? workstation.id : input.workstationId,
	};
}

export async function releaseWorkstation(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationReleaseInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	const leaseId = typeof input.leaseId === "string" ? input.leaseId.trim() : "";
	if (!leaseId) return { ok: false, error: "leaseId is required" };
	return releaseWorkstationAdapter(
		env,
		identity,
		{
			leaseId,
			cwd: input.cwd,
			preserveChanges: input.preserveChanges,
			reason: input.reason,
			traceId: input.traceId,
			workstationId: input.workstationId,
		},
		options,
	);
}
