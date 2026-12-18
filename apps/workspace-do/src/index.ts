import { sweepWorkspaceSchemaVersions } from "./schema-sweep";
import type { MemoryRevision } from "@tedix/agent-governance/types";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { withWorkspaceCoreStore } from "./core-store";
import type {
	SkillCollaborationMoveAction,
	SkillCollaborationMoveReport,
	SkillCollaborationWorkspaceParity,
} from "./workspace-output-admin";
import type { AgentBrowserChatOperation } from "@tedix/api-contract/schemas/agent-browser-chat";
import type { ChatImportConfirmInput } from "@tedix/api-contract/schemas/chat-import";
import {
	copyGadgetExecutionBody,
	readGadgetExecutionBody,
} from "./gadget-execution-archive";
import type {
	OsWorkspaceChangeRecordsQuery,
	OsWorkspaceChangeRecordsExport,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import type { ChangeRecordQuery } from "./adapters";
/**
 * Worker entry. Other workers reach a workspace object through the
 * `InternalEntrypoint` service binding (RPC) or by forwarding an HTTP request
 * (WebSocket subscribe, MCP). The public fetch serves only health.
 */
import {
	env as workerEnv,
	waitUntil,
	WorkerEntrypoint,
} from "cloudflare:workers";
import {
	installCoreChangeSink,
	relayCoreChanges,
} from "@tedix/db/core-store/work-change";
import type {
	SkillCollaborationOperation,
	SkillCollaborationQuery,
	SkillCollaborationResult,
} from "@tedix/db/queries/durable-sqlite/workspace-skill-collaboration";
import type {
	DocumentTransfer,
	DocumentTransferPackage,
	OutputOperation,
	OutputQuery,
	OutputQueryResult,
	WorkspaceOutputRuntime,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import {
	requireWorkspaceScope,
	tenantStoreStub,
} from "@tedix/db/tenant-store/router";
import {
	durableObjectStubByName,
	readDurableObjectJurisdiction,
} from "@tedix/worker-kit/durable-objects";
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
	PersonalHomeOwner,
	PersonalHomeRows,
	PersonalHomeRuntime,
} from "@tedix/db/queries/durable-sqlite/personal-home-rpc";
import { secureEqual } from "@tedix/worker-kit/request-auth";
import type { MemoryOwnerScope } from "@tedix/api-contract/schemas/memory-graph";
import type { MemoryOwnerAccess } from "@tedix/db/tenant-store/memory-owner";
import {
	queryOwnedMemory,
	type MemoryOperation,
	type MemoryQuery,
	type MemoryQueryResult,
} from "@tedix/db/queries/memory-graph/tenant-rpc";
import {
	queryOwnedTediMemory,
	type OrganizationMemoryOwner,
	type TediMemoryQuery,
} from "@tedix/db/queries/tedi-memory-store";
import type { WorkspaceRpc } from "./workspace-rpc";
import type { WorkspaceRecoveryPhase } from "./workspace-recovery-drill";
import { personChatsName, type PersonChatsOwner } from "./person-chats";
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
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { AgentRunReport } from "./run-report";
import type { TurnRequest, WorkspaceEnv, WorkspaceScope } from "./env";

installCoreChangeSink((changes) =>
	relayCoreChanges(workerEnv.API_SERVICE, changes, waitUntil),
);

export { WorkspaceDO } from "./do";
export { TurnFacet } from "./workspace-turn-facet";
export { WorkspaceBindingLoopback } from "./workspace-binding-loopback";
export { OrganizationLogStore } from "./organization-log";
export { OrganizationInteractionStore } from "./organization-interaction-store";

function stubFor(env: WorkspaceEnv, scope: WorkspaceScope): WorkspaceRpc {
	return tenantStoreStub(env.WORKSPACE, env, scope) as unknown as WorkspaceRpc;
}

function summarizeSkillCollaborationParity(
	workspaces: readonly SkillCollaborationMoveReport[],
) {
	return Promise.all(
		(workspaces[0]?.tables ?? []).map(async ({ table }, i) => {
			const rows = workspaces.map((w) => w.tables[i]!);
			return {
				table,
				coreRows: rows.reduce((n, t) => n + t.coreRows, 0),
				ownerRows: rows.reduce((n, t) => n + t.ownerRows, 0),
				coreSha256: await sha256Hex(rows.map((t) => t.coreSha256).join("\n")),
				ownerSha256: await sha256Hex(rows.map((t) => t.ownerSha256).join("\n")),
				match: rows.every((t) => t.match),
			};
		}),
	);
}

function personChatsStub(
	env: WorkspaceEnv,
	owner: PersonChatsOwner,
): WorkspaceRpc {
	return durableObjectStubByName(
		env.WORKSPACE,
		env,
		personChatsName(owner),
	) as unknown as WorkspaceRpc;
}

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

export class InternalEntrypoint
	extends WorkerEntrypoint<WorkspaceEnv>
	implements
		OrganizationLogRuntime,
		OrganizationLogRetentionRuntime,
		OrganizationAuditRuntime,
		OrganizationApprovalRuntime,
		OrganizationAttemptRuntime,
		OrganizationWorkStateRuntime,
		OrganizationWorkRecordRuntime,
		PersonalHomeRuntime,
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

	refreshPersonalHomePage<Kind extends keyof PersonalHomeRows>(
		owner: PersonalHomeOwner,
		kind: Kind,
		key: string,
		rows: PersonalHomeRows[Kind],
	) {
		return personChatsStub(this.env, owner).refreshPersonalHomePage(
			owner,
			kind,
			key,
			rows,
		);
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

	/** Internal service binding only; the operator supplies every provider inventory page. */
	sweepOwnSchemaVersions(objectIds: string[]) {
		return sweepWorkspaceSchemaVersions(this.env, objectIds);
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
	syncFeedOwnerStore(scope: WorkspaceScope) {
		if (
			this.env.WORKSPACE_FEED_PILOT !==
			JSON.stringify([scope.organizationId, scope.workspaceId])
		)
			return "disabled" as const;
		return stubFor(this.env, scope).syncFeedOwnerStore(scope);
	}
	syncCalendarOwnerStore(scope: WorkspaceScope) {
		if (
			this.env.WORKSPACE_CALENDAR_PILOT !==
			JSON.stringify([scope.organizationId, scope.workspaceId])
		)
			return "disabled" as const;
		return stubFor(this.env, scope).syncCalendarOwnerStore(scope);
	}
	readKernelConversationProjection(
		scope: WorkspaceScope,
		input: {
			conversationId: string;
			userId: string;
			includePins: boolean;
			includePolicy?: boolean;
		},
	) {
		if (
			this.env.WORKSPACE_CONVERSATION_PILOT !==
			JSON.stringify([scope.organizationId, scope.workspaceId])
		)
			return "disabled" as const;
		return stubFor(this.env, scope).readKernelConversationProjection(
			scope,
			input,
		);
	}
	async rehearseStorageRecovery(
		organizationId: string,
		agentId: string,
		drillId: string,
		phase: WorkspaceRecoveryPhase,
	) {
		const { workspaceRecoveryScope } =
			await import("./workspace-recovery-drill");
		const scope = await workspaceRecoveryScope(
			organizationId,
			agentId,
			drillId,
		);
		const stub = stubFor(this.env, scope);
		const result = await stub.rehearseStorageRecovery(
			scope,
			phase,
			agentId,
			drillId,
		);
		if (result.state === "restarting") {
			try {
				await stub.rehearseStorageRecovery(scope, "restart", agentId, drillId);
			} catch {
				// ctx.abort() disconnects the RPC; the verify phase is the proof.
			}
		}
		return result;
	}
	readGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		sha256: string,
	) {
		return stubFor(this.env, scope).readGadgetExecutionOutput(
			scope,
			executionId,
			sha256,
		);
	}
	copyGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		output: string,
	) {
		return stubFor(this.env, scope).copyGadgetExecutionOutput(
			scope,
			executionId,
			output,
		);
	}
	async archiveDetachedGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		output: string | null,
		sha256: string,
	) {
		const bucket = this.env.R2_BUCKET;
		if (output === null) {
			await readGadgetExecutionBody(bucket, scope, executionId, sha256);
		} else if (
			(await copyGadgetExecutionBody(bucket, scope, executionId, output))
				.sha256 !== sha256
		) {
			throw new Error("Workspace execution output digest changed");
		}
		return sha256;
	}
	prepareDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return stubFor(this.env, scope).prepareDocumentTransfer(scope, transfer);
	}
	importDocumentTransfer(
		scope: WorkspaceScope,
		payload: DocumentTransferPackage,
	) {
		return stubFor(this.env, scope).importDocumentTransfer(scope, payload);
	}
	confirmDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return stubFor(this.env, scope).confirmDocumentTransfer(scope, transfer);
	}
	removeDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return stubFor(this.env, scope).removeDocumentTransfer(scope, transfer);
	}
	transferOutput(
		scope: WorkspaceScope,
		outputId: string,
		targetWorkspaceId: string,
	) {
		return stubFor(this.env, scope).transferOutput(
			scope,
			outputId,
			targetWorkspaceId,
		);
	}
	refreshOutputProjection(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<void> {
		return (
			stubFor(this.env, scope) as WorkspaceRpc & WorkspaceOutputRuntime
		).refreshOutputProjection(scope, outputId);
	}
	workspaceSkillCollaboration<K extends SkillCollaborationOperation>(
		scope: WorkspaceScope,
		query: SkillCollaborationQuery<K>,
	): Promise<SkillCollaborationResult<K>> {
		return stubFor(this.env, scope).workspaceSkillCollaboration<K>(
			scope,
			query,
		);
	}

	/** Internal binding only. The caller must authorize and audit the operator and scope. */
	async reportWorkspaceSkillCollaborationParity(
		requested: WorkspaceScope,
		operatorId: string,
	): Promise<SkillCollaborationWorkspaceParity> {
		if (!operatorId?.trim())
			throw new Error("A skill collaboration parity report names its operator");
		const scope = requireWorkspaceScope(requested);
		try {
			return await stubFor(
				this.env,
				scope,
			).reportWorkspaceSkillCollaborationParity(scope);
		} catch {
			// Remote and database errors can carry row values or query arguments.
			return { ...scope, status: "unavailable" };
		}
	}

	/** Totals and digests cover only the workspaces successfully compared. */
	async reportOrganizationSkillCollaborationParity(
		organizationId: string,
		operatorId: string,
	) {
		if (!operatorId?.trim())
			throw new Error("A skill collaboration parity report names its operator");
		if (!organizationId?.trim())
			throw new Error(
				"A skill collaboration parity report names one organization",
			);
		const {
			listSkillCollaborationPilotWorkspaceIds,
			SkillCollaborationPilotLimitError,
		} =
			await import("@tedix/db/queries/durable-sqlite/workspace-skill-collaboration");
		let inventory: "complete" | "workspace_limit_exceeded" | "unavailable" =
			"complete";
		let workspaceIds: string[] = [];
		try {
			workspaceIds = await withWorkspaceCoreStore(this.env, this.ctx, () =>
				listSkillCollaborationPilotWorkspaceIds(
					coreQueryDb(this.env),
					organizationId,
				),
			);
		} catch (error) {
			inventory =
				error instanceof SkillCollaborationPilotLimitError
					? "workspace_limit_exceeded"
					: "unavailable";
		}
		const workspaces: SkillCollaborationWorkspaceParity[] = [];
		const compared: SkillCollaborationMoveReport[] = [];
		for (const workspaceId of workspaceIds) {
			const report = await this.reportWorkspaceSkillCollaborationParity(
				{ organizationId, workspaceId },
				operatorId,
			);
			workspaces.push(report);
			if (report.status === "compared") compared.push(report);
		}
		const complete =
			inventory === "complete" && compared.length === workspaces.length;
		return {
			organizationId,
			coverage: { inventory, complete, compared: compared.length },
			parity:
				complete && compared.length > 0 && compared.every((w) => w.parity),
			tables: await summarizeSkillCollaborationParity(compared),
			workspaces,
		};
	}

	/**
	 * Operator port for the skill collaboration pilot over every workspace of
	 * one organization: per-workspace reports plus per-table totals and an
	 * organization content hash. `import` requires the organization itself in
	 * `WORKSPACE_SKILL_COLLABORATION_PILOT`.
	 */
	async moveOrganizationSkillCollaboration(
		organizationId: string,
		action: SkillCollaborationMoveAction,
		operatorId: string,
	) {
		if (
			action === "import" &&
			this.env.WORKSPACE_SKILL_COLLABORATION_PILOT !== organizationId
		)
			throw new Error(
				"This organization is not selected for the skill collaboration pilot",
			);
		const { listSkillCollaborationPilotWorkspaceIds } =
			await import("@tedix/db/queries/durable-sqlite/workspace-skill-collaboration");
		const workspaceIds = await withWorkspaceCoreStore(this.env, this.ctx, () =>
			listSkillCollaborationPilotWorkspaceIds(
				coreQueryDb(this.env),
				organizationId,
			),
		);
		const workspaces: SkillCollaborationMoveReport[] = [];
		for (const workspaceId of workspaceIds) {
			const scope = { organizationId, workspaceId };
			workspaces.push(
				await stubFor(this.env, scope).moveWorkspaceSkillCollaboration(
					scope,
					action,
					operatorId,
				),
			);
		}
		return {
			organizationId,
			action,
			parity: workspaces.every((w) => w.parity),
			tables: await summarizeSkillCollaborationParity(workspaces),
			workspaces,
		};
	}

	outputQuery<K extends OutputOperation>(
		scope: WorkspaceScope,
		query: OutputQuery<K>,
	): Promise<OutputQueryResult<K>> {
		// A local run has no jurisdiction; everywhere else a new store must be in the EU.
		if (
			query.op === "initialize" &&
			this.env.ENVIRONMENT !== "development" &&
			readDurableObjectJurisdiction(this.env) !== "eu"
		)
			throw new Error(
				"Empty workspace initialization requires EU jurisdiction",
			);
		return (
			stubFor(this.env, scope) as WorkspaceRpc & WorkspaceOutputRuntime
		).outputQuery(scope, query);
	}
	/** Storage port; the gateway retains operation and per-fact authorization. */
	ownedMemory<K extends MemoryOperation>(
		owner: MemoryOwnerScope,
		access: MemoryOwnerAccess,
		query: MemoryQuery<K>,
	): Promise<MemoryQueryResult<K>> {
		return queryOwnedMemory(
			{
				plane: "do-local-sqlite",
				namespace: this.env.WORKSPACE,
				env: this.env,
			},
			owner,
			access,
			query,
		);
	}

	/** Tedi memory port; the gateway authorizes the tedi before calling. */
	ownedTediMemory(
		owner: OrganizationMemoryOwner,
		access: MemoryOwnerAccess,
		tediId: string,
		query: TediMemoryQuery,
	): Promise<unknown> {
		return queryOwnedTediMemory(
			{ namespace: this.env.WORKSPACE, env: this.env },
			owner,
			access,
			tediId,
			query,
		);
	}

	/**
	 * Operator move of one organization's tedi memory: `import` copies the
	 * shared rows into its owner store and switches when parity passes,
	 * `abort` stops an unfinished import, `restore` copies back and switches.
	 */
	async moveTediMemory(
		organizationId: string,
		action: "import" | "abort" | "restore",
		operatorId: string,
	) {
		if (!operatorId.trim())
			throw new Error("A tedi memory move names its operator");
		if (
			action === "import" &&
			this.env.TEDI_MEMORY_OWNER_PILOT !== organizationId
		)
			throw new Error(
				"This organization is not selected for the tedi memory owner store",
			);
		const { moveTediMemory } = await import("./tedi-memory-move");
		return moveTediMemory(this.env, organizationId, action, operatorId);
	}

	sendTurn(scope: WorkspaceScope, input: TurnRequest) {
		return stubFor(this.env, scope).sendTurn(scope, input);
	}
	agentBrowserChat(
		scope: WorkspaceScope,
		sessionId: string,
		operation: AgentBrowserChatOperation,
	) {
		return stubFor(this.env, scope).agentBrowserChat(
			scope,
			sessionId,
			operation,
		);
	}
	deliverConversationWorkChanges(link: ConversationWorkLink) {
		return stubFor(this.env, link).deliverConversationWorkChanges(link);
	}

	reportAgentRun(scope: WorkspaceScope, report: AgentRunReport) {
		return stubFor(this.env, scope).reportAgentRun(scope, report);
	}
	cancelTurn(scope: WorkspaceScope, turnId: string) {
		return stubFor(this.env, scope).cancelTurn(scope, turnId);
	}
	readEvents(
		scope: WorkspaceScope,
		input?: { conversationId?: string | null; after?: number; limit?: number },
	) {
		return stubFor(this.env, scope).readEvents(scope, input);
	}
	readLedger(
		scope: WorkspaceScope,
		conversationId: string,
		input?: { before?: number | null; limit?: number },
	) {
		return stubFor(this.env, scope).readLedger(scope, conversationId, input);
	}
	listConversations(scope: WorkspaceScope) {
		return stubFor(this.env, scope).listConversations(scope);
	}
	listPersonSchedules(scope: WorkspaceScope, userId: string) {
		return stubFor(this.env, scope).listPersonSchedules(scope, userId);
	}
	cancelPersonSchedule(scope: WorkspaceScope, userId: string, id: string) {
		return stubFor(this.env, scope).cancelPersonSchedule(scope, userId, id);
	}
	rebuildPersonChats(scope: WorkspaceScope, previousUserIds?: string[]) {
		return stubFor(this.env, scope).rebuildPersonChats(scope, previousUserIds);
	}
	/** One person's workspace chats for Home; the api checks access per workspace. */
	listPersonChats(owner: PersonChatsOwner, limit?: number) {
		return personChatsStub(this.env, owner).listPersonChats(owner, limit);
	}
	forgetPersonChatWorkspace(owner: PersonChatsOwner, workspaceId: string) {
		return personChatsStub(this.env, owner).forgetPersonChatWorkspace(
			owner,
			workspaceId,
		);
	}
	hasConversation(scope: WorkspaceScope, conversationId: string) {
		return stubFor(this.env, scope).hasConversation(scope, conversationId);
	}
	importExternalConversation(
		scope: WorkspaceScope,
		userId: string,
		input: ChatImportConfirmInput,
	) {
		return stubFor(this.env, scope).importExternalConversation(
			scope,
			userId,
			input,
		);
	}
	conversationRedirect(scope: WorkspaceScope, conversationId: string) {
		return stubFor(this.env, scope).conversationRedirect(scope, conversationId);
	}
	moveConversation(
		scope: WorkspaceScope,
		conversationId: string,
		targetWorkspaceId: string,
	) {
		return stubFor(this.env, scope).moveConversation(
			scope,
			conversationId,
			targetWorkspaceId,
		);
	}
	listConversationTurnIds(scope: WorkspaceScope, conversationId: string) {
		return stubFor(this.env, scope).listConversationTurnIds(
			scope,
			conversationId,
		);
	}
	readTurn(scope: WorkspaceScope, turnId: string) {
		return stubFor(this.env, scope).readTurn(scope, turnId);
	}
	awaitTurn(scope: WorkspaceScope, turnId: string, timeoutMs: number) {
		return stubFor(this.env, scope).awaitTurn(scope, turnId, timeoutMs);
	}
	exportMemory(scope: WorkspaceScope) {
		return stubFor(this.env, scope).exportMemory(scope);
	}
	readBrief(scope: WorkspaceScope, userId?: string) {
		return stubFor(this.env, scope).readBrief(scope, userId);
	}
	setMemoryMode(
		scope: WorkspaceScope,
		userId: string,
		mode: import("@tedix/api-contract/schemas/memory-revision").WorkspaceMemoryMode,
	) {
		return stubFor(this.env, scope).setMemoryMode(scope, userId, mode);
	}
	reviewBriefMemory(
		scope: WorkspaceScope,
		revisionId: string,
		decision: "approve" | "reject",
		userId: string,
	) {
		return stubFor(this.env, scope).reviewBriefMemory(
			scope,
			revisionId,
			decision,
			userId,
		);
	}
	importMemoryRevisions(scope: WorkspaceScope, revisions: MemoryRevision[]) {
		return stubFor(this.env, scope).importMemoryRevisions(scope, revisions);
	}
	exportChangeRecords(
		scope: WorkspaceScope,
		query: OsWorkspaceChangeRecordsQuery,
	): Promise<OsWorkspaceChangeRecordsExport> {
		return stubFor(this.env, scope).exportChangeRecords(scope, query);
	}
	readChangeRecords(scope: WorkspaceScope, query?: ChangeRecordQuery) {
		return stubFor(this.env, scope).readChangeRecords(scope, query);
	}
	readFileActionUndo(scope: WorkspaceScope, approvalId: string) {
		return stubFor(this.env, scope).readFileActionUndo(scope, approvalId);
	}

	readMessages(scope: WorkspaceScope, conversationId: string, limit?: number) {
		return stubFor(this.env, scope).readMessages(scope, conversationId, limit);
	}
	decideApproval(
		scope: WorkspaceScope,
		input: {
			approvalId: string;
			decision: "approve" | "deny";
			by: string;
			note?: string;
			likeThis?: boolean;
		},
	) {
		return stubFor(this.env, scope).decideApproval(scope, input);
	}
	/** WebSocket subscribe and MCP: forwarded with the scope headers set by the caller. */
	override fetch(request: Request): Promise<Response> {
		if (request.method === "GET" && new URL(request.url).pathname === "/health")
			return Promise.resolve(workspaceHealth(this.env));
		const organizationId = request.headers.get("X-Workspace-Org");
		const workspaceId = request.headers.get("X-Workspace-Id");
		if (!organizationId || !workspaceId)
			return Promise.resolve(
				new Response("X-Workspace-Org and X-Workspace-Id are required", {
					status: 400,
				}),
			);
		return stubFor(this.env, { organizationId, workspaceId }).fetch(request);
	}
}

/**
 * A workspace app capability's output read, bound from the app host: the same
 * canonical hydrated current revision the API composes, served beside the
 * object that owns it. Read-only — the host's session grant authorizes the
 * caller; this entrypoint answers only rows the workspace already owns.
 */
export class WorkspaceOutputReadEntrypoint extends WorkerEntrypoint<WorkspaceEnv> {
	readCurrentOutput(scope: WorkspaceScope, outputId: string) {
		return stubFor(this.env, scope).readCurrentWorkspaceOutput(scope, outputId);
	}
}

const LOCAL_SEED_PATH = /^\/local-demo\/workspaces\/([^/]+)\/([^/]+)$/;

/** The local demo launcher's seed call; never served outside development. */
async function seedLocalDemo(
	request: Request,
	env: WorkspaceEnv,
	match: RegExpMatchArray,
): Promise<Response> {
	const token = env.LOCAL_WORKSPACE_SEED_TOKEN?.trim();
	const presented = request.headers
		.get("Authorization")
		?.replace(/^Bearer\s+/i, "")
		.trim();
	if (request.method !== "POST" || !(await secureEqual(presented, token)))
		return new Response("Unauthorized", { status: 401 });
	const scope: WorkspaceScope = {
		organizationId: decodeURIComponent(match[1] ?? ""),
		workspaceId: decodeURIComponent(match[2] ?? ""),
	};
	const tables = (await request.json()) as Record<
		string,
		Record<string, string | number | null>[]
	>;
	return Response.json(await stubFor(env, scope).seedLocalDemo(scope, tables));
}

function workspaceHealth(env: WorkspaceEnv): Response {
	const deployedSha = env.GIT_SHA || "unknown";
	return Response.json(
		{
			status: "ok",
			service: "workspace-do",
			sha: deployedSha,
			deployedSha,
			timestamp: new Date().toISOString(),
		},
		{ headers: { "Cache-Control": "no-store" } },
	);
}

export default {
	async fetch(request: Request, env: WorkspaceEnv): Promise<Response> {
		const url = new URL(request.url);
		const seed = url.pathname.match(LOCAL_SEED_PATH);
		if (seed && env.ENVIRONMENT === "development")
			return seedLocalDemo(request, env, seed);
		if (url.pathname === "/health") return workspaceHealth(env);
		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<WorkspaceEnv>;
