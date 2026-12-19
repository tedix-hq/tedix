import { WorkerEntrypoint } from "cloudflare:workers";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv } from "./env";
import type {
	GatewayChangeRecordCheckpointQuery,
	GatewayChangeRecordRangeParams,
	OrganizationLogAppendInput,
	OrganizationLogRetentionRuntime,
	OrganizationLogRuntime,
	OrganizationAuditRuntime,
	OrganizationAuditEvent,
} from "@tedix/db/queries/durable-sqlite/organization-log-rpc";
import type {
	CoordinationResponse,
	InteractionHistoryPage,
	OrganizationInteractionRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type {
	OrganizationApprovalRuntime,
	TediApprovalProposalPayload,
	WorkApprovalInboxInput,
} from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import type {
	OrganizationAttemptClaimInput,
	OrganizationAttemptConfirmInput,
	OrganizationAttemptHeartbeatInput,
	OrganizationAttemptPauseInput,
	OrganizationAttemptReleaseInput,
	OrganizationAttemptResumeInput,
	OrganizationAttemptRuntime,
	OrganizationAttemptSettleInput,
} from "@tedix/db/queries/durable-sqlite/organization-attempt-rpc";
import type { OrganizationMachineRuntime } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import type { OrganizationWorkRecordRuntime } from "@tedix/db/queries/durable-sqlite/organization-work-record-rpc";
import type {
	OrganizationAgentSessionIdentity,
	OrganizationResourceReserveInput,
	OrganizationWorkStateRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-work-state-rpc";
import {
	dispatchShadowOrganizations,
	type DispatchShadowSampleInput,
	type OrganizationDispatchShadowRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-dispatch-shadow-rpc";
import type { DecideWorkApprovalParams } from "@tedix/db/queries/work-items/approvals";

/**
 * The organization's log store, or undefined while this Worker has no
 * `ORGANIZATION_LOG` binding (appends then answer `forward` and reads
 * `not_live`, and the api fails the call).
 */
function organizationLog(
	env: WorkspaceEnv,
	organizationId: string,
):
	| (OrganizationLogRuntime &
			OrganizationAuditRuntime &
			OrganizationLogRetentionRuntime)
	| undefined {
	const namespace = (env as { ORGANIZATION_LOG?: DurableObjectNamespace })
		.ORGANIZATION_LOG;
	if (!namespace) return undefined;
	return durableObjectStubByName(
		namespace,
		env,
		`org:${organizationId}`,
	) as unknown as OrganizationLogRuntime &
		OrganizationAuditRuntime &
		OrganizationLogRetentionRuntime;
}

export abstract class OrganizationServiceRpc
	extends WorkerEntrypoint<WorkspaceEnv>
	implements
		OrganizationLogRuntime,
		OrganizationLogRetentionRuntime,
		OrganizationAuditRuntime,
		OrganizationApprovalRuntime,
		OrganizationAttemptRuntime,
		OrganizationWorkStateRuntime,
		OrganizationWorkRecordRuntime,
		OrganizationDispatchShadowRuntime,
		OrganizationInteractionRuntime
{
	#interactionStore(orgId: string, dispatchShadow = false) {
		const bindings = this.env as WorkspaceEnv & {
			ORGANIZATION_INTERACTIONS?: DurableObjectNamespace;
			ORGANIZATION_INTERACTION_PILOT?: string;
		};
		if (
			!bindings.ORGANIZATION_INTERACTIONS ||
			(dispatchShadow
				? !dispatchShadowOrganizations(bindings).includes(orgId)
				: bindings.ORGANIZATION_INTERACTION_PILOT !== orgId)
		)
			throw new Error("Organization interaction pilot is unavailable");
		return durableObjectStubByName(
			bindings.ORGANIZATION_INTERACTIONS,
			bindings,
			`org:${orgId}`,
		) as unknown as {
			pilotRead: OrganizationInteractionRuntime["organizationInteractionRead"];
			pilotRespond: OrganizationInteractionRuntime["organizationInteractionRespond"];
			pilotDecideApproval: OrganizationApprovalRuntime["organizationApprovalDecide"];
			pilotApprovalInbox: OrganizationApprovalRuntime["organizationApprovalInbox"];
			pilotTediApprovalPayloads: OrganizationApprovalRuntime["organizationTediApprovalPayloads"];
			pilotAttemptClaim: OrganizationAttemptRuntime["organizationAttemptClaim"];
			pilotAttemptConfirm: OrganizationAttemptRuntime["organizationAttemptConfirm"];
			pilotAttemptRelease: OrganizationAttemptRuntime["organizationAttemptRelease"];
			pilotAttemptHeartbeat: OrganizationAttemptRuntime["organizationAttemptHeartbeat"];
			pilotAttemptSettle: OrganizationAttemptRuntime["organizationAttemptSettle"];
			pilotAttemptPause: OrganizationAttemptRuntime["organizationAttemptPause"];
			pilotAttemptResume: OrganizationAttemptRuntime["organizationAttemptResume"];
			pilotAttemptReplay: OrganizationAttemptRuntime["organizationAttemptReplay"];
			pilotDispatchShadowSample: OrganizationDispatchShadowRuntime["organizationDispatchShadowSample"];
			pilotResourceReserve: OrganizationWorkStateRuntime["organizationResourceReserve"];
			pilotAgentSessionRecord: OrganizationWorkStateRuntime["organizationAgentSessionRecord"];
			pilotAgentSessionRevoke: OrganizationWorkStateRuntime["organizationAgentSessionRevoke"];
			pilotAgentSessionEntry: OrganizationWorkStateRuntime["organizationAgentSessionEntry"];
			pilotMachineCallCreate: OrganizationMachineRuntime["organizationMachineCallCreate"];
			pilotMachineCallRead: OrganizationMachineRuntime["organizationMachineCallRead"];
			pilotMachineCallsList: OrganizationMachineRuntime["organizationMachineCallsList"];
			pilotMachineCommandStop: OrganizationMachineRuntime["organizationMachineCommandStop"];
			pilotMachineCommandRecover: OrganizationMachineRuntime["organizationMachineCommandRecover"];
			pilotMachineClaim: OrganizationMachineRuntime["organizationMachineClaim"];
			pilotMachineLeaseAcquire: OrganizationMachineRuntime["organizationMachineLeaseAcquire"];
			pilotWorkstationLeasePayloadPut: OrganizationMachineRuntime["organizationWorkstationLeasePayloadPut"];
			pilotWorkstationLeaseSync: OrganizationMachineRuntime["organizationWorkstationLeaseSync"];
			saveWorkstationLeaseRefs: OrganizationMachineRuntime["saveWorkstationLeaseRefs"];
			readWorkstationLeaseRefs: OrganizationMachineRuntime["readWorkstationLeaseRefs"];
			pilotMachineStateExport: OrganizationMachineRuntime["organizationMachineStateExport"];
			pilotMachineStateRestore: OrganizationMachineRuntime["organizationMachineStateRestore"];
			pilotWorkRecordSync: OrganizationWorkRecordRuntime["organizationWorkRecordSync"];
			pilotWorkRecordParity: OrganizationWorkRecordRuntime["organizationWorkRecordParity"];
			pilotWorkRecordExport: OrganizationWorkRecordRuntime["organizationWorkRecordExport"];
			pilotWorkRecordRestore: OrganizationWorkRecordRuntime["organizationWorkRecordRestore"];
		};
	}

	organizationInteractionRead(
		orgId: string,
		interactionId: string,
		page: InteractionHistoryPage,
	) {
		return this.#interactionStore(orgId).pilotRead(orgId, interactionId, page);
	}

	organizationInteractionRespond(orgId: string, input: CoordinationResponse) {
		return this.#interactionStore(orgId).pilotRespond(orgId, input);
	}

	organizationApprovalDecide(input: DecideWorkApprovalParams) {
		return this.#interactionStore(input.orgId).pilotDecideApproval(input);
	}

	organizationApprovalInbox(input: WorkApprovalInboxInput) {
		return this.#interactionStore(input.orgId).pilotApprovalInbox(input);
	}

	organizationTediApprovalPayloads(
		orgId: string,
		proposals: TediApprovalProposalPayload[],
	) {
		return this.#interactionStore(orgId).pilotTediApprovalPayloads(
			orgId,
			proposals,
		);
	}

	organizationAttemptClaim(input: OrganizationAttemptClaimInput) {
		return this.#interactionStore(input.orgId).pilotAttemptClaim(input);
	}

	organizationAttemptConfirm(input: OrganizationAttemptConfirmInput) {
		return this.#interactionStore(input.orgId).pilotAttemptConfirm(input);
	}

	organizationAttemptRelease(input: OrganizationAttemptReleaseInput) {
		return this.#interactionStore(input.orgId).pilotAttemptRelease(input);
	}

	organizationAttemptHeartbeat(input: OrganizationAttemptHeartbeatInput) {
		return this.#interactionStore(input.orgId).pilotAttemptHeartbeat(input);
	}

	organizationAttemptPause(input: OrganizationAttemptPauseInput) {
		return this.#interactionStore(input.orgId).pilotAttemptPause(input);
	}

	organizationAttemptResume(input: OrganizationAttemptResumeInput) {
		return this.#interactionStore(input.orgId).pilotAttemptResume(input);
	}

	organizationAttemptReplay(input: OrganizationAttemptSettleInput) {
		return this.#interactionStore(input.orgId).pilotAttemptReplay(input);
	}

	organizationAttemptSettle(input: OrganizationAttemptSettleInput) {
		return this.#interactionStore(input.orgId).pilotAttemptSettle(input);
	}

	organizationDispatchShadowSample(input: DispatchShadowSampleInput) {
		return this.#interactionStore(input.orgId, true).pilotDispatchShadowSample(
			input,
		);
	}

	organizationResourceReserve(input: OrganizationResourceReserveInput) {
		return this.#interactionStore(input.orgId).pilotResourceReserve(input);
	}

	organizationAgentSessionRecord(
		input: Parameters<
			OrganizationWorkStateRuntime["organizationAgentSessionRecord"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotAgentSessionRecord(input);
	}

	organizationAgentSessionRevoke(
		input: OrganizationAgentSessionIdentity & { now: string },
	) {
		return this.#interactionStore(input.orgId).pilotAgentSessionRevoke(input);
	}

	organizationMachineCallCreate(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCallCreate"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotMachineCallCreate(input);
	}

	organizationMachineCallRead(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCallRead"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotMachineCallRead(input);
	}

	organizationMachineCallsList(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCallsList"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotMachineCallsList(input);
	}

	organizationMachineCommandStop(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCommandStop"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotMachineCommandStop(input);
	}

	organizationMachineCommandRecover(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCommandRecover"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotMachineCommandRecover(
			input,
		);
	}

	organizationMachineClaim(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineClaim"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotMachineClaim(input);
	}

	organizationMachineLeaseAcquire(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineLeaseAcquire"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotMachineLeaseAcquire(input);
	}

	organizationMachineStateExport(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineStateExport"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotMachineStateExport(input);
	}

	organizationMachineStateRestore(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineStateRestore"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotMachineStateRestore(input);
	}

	organizationWorkRecordSync(
		input: Parameters<
			OrganizationWorkRecordRuntime["organizationWorkRecordSync"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotWorkRecordSync(input);
	}

	organizationWorkRecordParity(
		input: Parameters<
			OrganizationWorkRecordRuntime["organizationWorkRecordParity"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotWorkRecordParity(input);
	}

	organizationWorkRecordExport(
		input: Parameters<
			OrganizationWorkRecordRuntime["organizationWorkRecordExport"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotWorkRecordExport(input);
	}

	organizationWorkRecordRestore(
		input: Parameters<
			OrganizationWorkRecordRuntime["organizationWorkRecordRestore"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotWorkRecordRestore(input);
	}

	organizationWorkstationLeasePayloadPut(
		input: Parameters<
			OrganizationMachineRuntime["organizationWorkstationLeasePayloadPut"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).pilotWorkstationLeasePayloadPut(
			input,
		);
	}

	organizationWorkstationLeaseSync(input: { orgId: string; leaseId: string }) {
		return this.#interactionStore(input.orgId).pilotWorkstationLeaseSync(input);
	}

	saveWorkstationLeaseRefs(
		input: Parameters<
			OrganizationMachineRuntime["saveWorkstationLeaseRefs"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).saveWorkstationLeaseRefs(input);
	}

	readWorkstationLeaseRefs(
		input: Parameters<
			OrganizationMachineRuntime["readWorkstationLeaseRefs"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).readWorkstationLeaseRefs(input);
	}

	organizationAgentSessionEntry(input: OrganizationAgentSessionIdentity) {
		return this.#interactionStore(input.orgId).pilotAgentSessionEntry(input);
	}

	async organizationAuditAppend(
		organizationId: string,
		events: OrganizationAuditEvent[],
		ignoreDuplicateIds?: string[],
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationAuditAppend(organizationId, events, ignoreDuplicateIds)
			: { status: "not_live" as const };
	}
	async organizationAuditGet(organizationId: string, id: string) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationAuditGet(organizationId, id)
			: { status: "not_live" as const };
	}
	async organizationLogAppend(
		organizationId: string,
		input: OrganizationLogAppendInput,
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogAppend(organizationId, input)
			: { status: "forward" as const };
	}
	async organizationLogList(
		organizationId: string,
		query: Parameters<OrganizationLogRuntime["organizationLogList"]>[1],
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogList(organizationId, query)
			: { status: "not_live" as const };
	}
	async organizationLogGet(organizationId: string, id: string) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogGet(organizationId, id)
			: { status: "not_live" as const };
	}
	async organizationLogRange(
		organizationId: string,
		range: GatewayChangeRecordRangeParams,
		page: { afterSequence?: number; limit: number },
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogRange(organizationId, range, page)
			: { status: "not_live" as const };
	}
	async organizationLogCheckpoints(
		organizationId: string,
		query: GatewayChangeRecordCheckpointQuery,
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogCheckpoints(organizationId, query)
			: { status: "not_live" as const };
	}
	async organizationLogRetention(
		organizationId: string,
		query: Parameters<
			OrganizationLogRetentionRuntime["organizationLogRetention"]
		>[1],
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogRetention(organizationId, query)
			: { status: "not_live" as const };
	}
}
