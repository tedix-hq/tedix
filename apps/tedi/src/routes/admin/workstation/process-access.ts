import type { WorkstationSeatRole } from "@tedix/api-contract/schemas/workstation";
import { coreDb } from "@tedix/db/core-store/scope";
import type { Context } from "hono";
import { coreStoreReady } from "../../../core-store";
import type { AppEnv } from "../../../types";
import { getWorkstationLeaseBundle } from "../../../workstation/persistence";
import { ACTIVE_WORKSTATION_PROFILE_ID } from "./constants";
import {
	ACTIVE_WORKSTATION_PARTICIPANT_STATUSES,
	workstationApprovalEscalation,
} from "./process-runtime";
import { activeWorkstationIdentity, stringBodyValue } from "./shared";
import type { WorkstationJobStatus, WorkstationProcessContext } from "./types";

export async function workstationProcessAccessForRequest(
	c: Context<AppEnv>,
	body: Record<string, unknown>,
	context: WorkstationProcessContext | null,
	options: { allowReleasedRead?: boolean } = {},
): Promise<
	| {
			ok: true;
			leadParticipantId: string | null;
			participantId: string | null;
			participantRole: WorkstationSeatRole | null;
			participantTediId: string;
	  }
	| {
			ok: false;
			error: string;
			status: number;
			leadParticipantId?: string | null;
			participantId?: string | null;
			participantRole?: WorkstationSeatRole | null;
			retryable?: boolean;
	  }
> {
	const tediConfig = c.get("tediConfig");
	const identity = activeWorkstationIdentity(tediConfig);
	const requestedLeaseId = stringBodyValue(body, "leaseId");
	const requestedWorkstationId = stringBodyValue(body, "workstationId");
	const requestedParticipantId = stringBodyValue(body, "participantId");
	const contextLeaseId = context?.leaseId ?? null;
	const contextWorkstationId = context?.workstationId ?? null;
	if (
		requestedLeaseId &&
		contextLeaseId &&
		requestedLeaseId !== contextLeaseId
	) {
		return {
			ok: false,
			error: `process belongs to lease ${contextLeaseId}, not ${requestedLeaseId}`,
			status: 403,
		};
	}
	if (
		requestedWorkstationId &&
		contextWorkstationId &&
		requestedWorkstationId !== contextWorkstationId
	) {
		return {
			ok: false,
			error: `process belongs to workstation ${contextWorkstationId}, not ${requestedWorkstationId}`,
			status: 403,
		};
	}

	const leaseId = requestedLeaseId ?? contextLeaseId;
	const workstationId = requestedWorkstationId ?? contextWorkstationId;
	if (!leaseId) {
		const participantId =
			requestedParticipantId ??
			context?.participantId ??
			identity.leadParticipantId;
		const leadParticipantId =
			context?.leadParticipantId ?? identity.leadParticipantId;
		return {
			ok: true,
			leadParticipantId,
			participantId,
			participantRole: participantId === leadParticipantId ? "lead" : null,
			participantTediId: tediConfig.id,
		};
	}
	if (leaseId === identity.leaseId) {
		if (workstationId && workstationId !== identity.workstationId) {
			return {
				ok: false,
				error: `workstationId ${workstationId} does not match lease ${leaseId}`,
				status: 403,
			};
		}
		const participantId =
			requestedParticipantId ??
			context?.participantId ??
			identity.leadParticipantId;
		const leadParticipantId =
			context?.leadParticipantId ?? identity.leadParticipantId;
		return {
			ok: true,
			leadParticipantId,
			participantId,
			participantRole: participantId === leadParticipantId ? "lead" : null,
			participantTediId: tediConfig.id,
		};
	}
	if (!requestedLeaseId && context?.participantTediId === tediConfig.id) {
		return {
			ok: true,
			leadParticipantId: context.leadParticipantId,
			participantId: context.participantId,
			participantRole:
				context.participantId === context.leadParticipantId ? "lead" : null,
			participantTediId: context.participantTediId,
		};
	}
	if (!coreStoreReady(c.env)) {
		return {
			ok: false,
			error: "workstation lease access requires DB persistence",
			status: 503,
		};
	}
	const bundle = await getWorkstationLeaseBundle(coreDb(c.env), leaseId);
	if (!bundle) {
		return {
			ok: false,
			error: `workstation lease not found: ${leaseId}`,
			status: 404,
		};
	}
	const lease = bundle.workstationLease;
	if (lease.organizationId !== tediConfig.organizationId) {
		return {
			ok: false,
			error: `workstation lease ${leaseId} is not in this organization`,
			status: 403,
		};
	}
	if (lease.profileId !== ACTIVE_WORKSTATION_PROFILE_ID) {
		return {
			ok: false,
			error: `workstation lease ${leaseId} is not a workstation`,
			status: 400,
		};
	}
	if (workstationId && workstationId !== bundle.workstation.id) {
		return {
			ok: false,
			error: `workstationId ${workstationId} does not match lease ${leaseId}`,
			status: 403,
		};
	}
	const explicitParticipantId = stringBodyValue(body, "participantId");
	const participant =
		(explicitParticipantId
			? lease.participants.find(
					(candidate) => candidate.id === explicitParticipantId,
				)
			: lease.participants.find(
					(candidate) => candidate.tediId === tediConfig.id,
				)) ?? null;
	if (!participant || participant.tediId !== tediConfig.id) {
		return {
			ok: false,
			error: `workstation lease ${leaseId} has no participant for tedi ${tediConfig.id}`,
			status: 403,
		};
	}
	if (!ACTIVE_WORKSTATION_PARTICIPANT_STATUSES.has(participant.status)) {
		if (options.allowReleasedRead) {
			const leadParticipantId =
				context?.leadParticipantId ??
				lease.participants.find((candidate) => candidate.role === "lead")?.id ??
				lease.participants[0]?.id ??
				null;
			return {
				ok: true,
				leadParticipantId,
				participantId: participant.id,
				participantRole: participant.role,
				participantTediId: participant.tediId,
			};
		}
		return {
			ok: false,
			error: `workstation participant ${participant.id} is not active`,
			status: 403,
			participantId: participant.id,
			participantRole: participant.role,
			retryable: false,
		};
	}
	const leadParticipantId =
		context?.leadParticipantId ??
		lease.participants.find((candidate) => candidate.role === "lead")?.id ??
		lease.participants[0]?.id ??
		null;
	return {
		ok: true,
		leadParticipantId,
		participantId: participant.id,
		participantRole: participant.role,
		participantTediId: participant.tediId,
	};
}

const WORKSTATION_CANCEL_AUTHORITY_ROLES = new Set<WorkstationSeatRole>([
	"lead",
	"operator",
]);

export async function workstationCancellationAuthority(
	c: Context<AppEnv>,
	body: Record<string, unknown>,
	job: WorkstationJobStatus,
): Promise<
	| { ok: true }
	| {
			ok: false;
			reason: "invalid_session" | "participant_not_authorized";
			error: string;
			escalation?: ReturnType<typeof workstationApprovalEscalation>;
			ownerParticipantId?: string;
			requestingParticipantId?: string | null;
			requestingParticipantRole?: WorkstationSeatRole | null;
	  }
> {
	const ownerParticipantId = job.context?.participantId;
	if (!ownerParticipantId) return { ok: true };
	const access = await workstationProcessAccessForRequest(c, body, job.context);
	if (!access.ok) {
		return {
			ok: false,
			reason: "invalid_session",
			error: access.error,
			ownerParticipantId,
			requestingParticipantId: access.participantId ?? null,
		};
	}
	const requestingParticipantId = access.participantId;
	const leadParticipantId =
		job.context?.leadParticipantId ?? access.leadParticipantId;
	if (
		requestingParticipantId === ownerParticipantId ||
		requestingParticipantId === leadParticipantId ||
		(access.participantRole !== null &&
			WORKSTATION_CANCEL_AUTHORITY_ROLES.has(access.participantRole))
	) {
		return { ok: true };
	}
	const requiredRoles = Array.from(WORKSTATION_CANCEL_AUTHORITY_ROLES);
	return {
		ok: false,
		escalation: workstationApprovalEscalation({
			approvalKind: "workstation.process.cancel",
			ownerParticipantId,
			reason: "participant_role_requires_approval",
			requestingParticipantId,
			requestingParticipantRole: access.participantRole,
			requiredRoles,
		}),
		reason: "participant_not_authorized",
		error: `participant ${requestingParticipantId} with role ${access.participantRole ?? "unknown"} cannot cancel process owned by ${ownerParticipantId} without approval`,
		ownerParticipantId,
		requestingParticipantId,
		requestingParticipantRole: access.participantRole,
	};
}
