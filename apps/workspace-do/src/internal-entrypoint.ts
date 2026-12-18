import { sweepWorkspaceSchemaVersions } from "./schema-sweep";
import type { MemoryRevision } from "@tedix/agent-governance/types";
import type {
	SkillCollaborationMoveAction,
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
import type {
	PersonalHomeOwner,
	PersonalHomeRows,
	PersonalHomeRuntime,
} from "@tedix/db/queries/durable-sqlite/personal-home-rpc";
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
import type { WorkspaceRecoveryPhase } from "./workspace-recovery-drill";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { AgentRunReport } from "./run-report";
import type { TurnRequest, WorkspaceEnv, WorkspaceScope } from "./env";
import { readDurableObjectJurisdiction } from "@tedix/worker-kit/durable-objects";
import type { PersonChatsOwner } from "./person-chats";
import type { WorkspaceRpc } from "./workspace-rpc";
import { OrganizationServiceRpc } from "./organization-service-rpc";
import { fetchInternalWorkspace } from "./workspace-http";
import { personChatsStub, workspaceStub } from "./workspace-service-stubs";
import {
	moveOrganizationSkillCollaboration,
	reportOrganizationSkillCollaborationParity,
	reportWorkspaceSkillCollaborationParity,
} from "./workspace-skill-collaboration-rpc";

export class InternalEntrypoint
	extends OrganizationServiceRpc
	implements PersonalHomeRuntime
{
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

	/** Internal service binding only; the operator supplies every provider inventory page. */
	sweepOwnSchemaVersions(objectIds: string[]) {
		return sweepWorkspaceSchemaVersions(this.env, objectIds);
	}

	syncFeedOwnerStore(scope: WorkspaceScope) {
		if (
			this.env.WORKSPACE_FEED_PILOT !==
			JSON.stringify([scope.organizationId, scope.workspaceId])
		)
			return "disabled" as const;
		return workspaceStub(this.env, scope).syncFeedOwnerStore(scope);
	}
	syncCalendarOwnerStore(scope: WorkspaceScope) {
		if (
			this.env.WORKSPACE_CALENDAR_PILOT !==
			JSON.stringify([scope.organizationId, scope.workspaceId])
		)
			return "disabled" as const;
		return workspaceStub(this.env, scope).syncCalendarOwnerStore(scope);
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
		return workspaceStub(this.env, scope).readKernelConversationProjection(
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
		const stub = workspaceStub(this.env, scope);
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
		return workspaceStub(this.env, scope).readGadgetExecutionOutput(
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
		return workspaceStub(this.env, scope).copyGadgetExecutionOutput(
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
		return workspaceStub(this.env, scope).prepareDocumentTransfer(
			scope,
			transfer,
		);
	}
	importDocumentTransfer(
		scope: WorkspaceScope,
		payload: DocumentTransferPackage,
	) {
		return workspaceStub(this.env, scope).importDocumentTransfer(
			scope,
			payload,
		);
	}
	confirmDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return workspaceStub(this.env, scope).confirmDocumentTransfer(
			scope,
			transfer,
		);
	}
	removeDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return workspaceStub(this.env, scope).removeDocumentTransfer(
			scope,
			transfer,
		);
	}
	transferOutput(
		scope: WorkspaceScope,
		outputId: string,
		targetWorkspaceId: string,
	) {
		return workspaceStub(this.env, scope).transferOutput(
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
			workspaceStub(this.env, scope) as WorkspaceRpc & WorkspaceOutputRuntime
		).refreshOutputProjection(scope, outputId);
	}
	workspaceSkillCollaboration<K extends SkillCollaborationOperation>(
		scope: WorkspaceScope,
		query: SkillCollaborationQuery<K>,
	): Promise<SkillCollaborationResult<K>> {
		return workspaceStub(this.env, scope).workspaceSkillCollaboration<K>(
			scope,
			query,
		);
	}

	/** Internal binding only. The caller must authorize and audit the operator and scope. */
	reportWorkspaceSkillCollaborationParity(
		requested: WorkspaceScope,
		operatorId: string,
	): Promise<SkillCollaborationWorkspaceParity> {
		return reportWorkspaceSkillCollaborationParity(
			this.env,
			requested,
			operatorId,
		);
	}

	reportOrganizationSkillCollaborationParity(
		organizationId: string,
		operatorId: string,
	) {
		return reportOrganizationSkillCollaborationParity(
			this.env,
			this.ctx,
			organizationId,
			operatorId,
		);
	}

	moveOrganizationSkillCollaboration(
		organizationId: string,
		action: SkillCollaborationMoveAction,
		operatorId: string,
	) {
		return moveOrganizationSkillCollaboration(
			this.env,
			this.ctx,
			organizationId,
			action,
			operatorId,
		);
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
			workspaceStub(this.env, scope) as WorkspaceRpc & WorkspaceOutputRuntime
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
		return workspaceStub(this.env, scope).sendTurn(scope, input);
	}
	agentBrowserChat(
		scope: WorkspaceScope,
		sessionId: string,
		operation: AgentBrowserChatOperation,
	) {
		return workspaceStub(this.env, scope).agentBrowserChat(
			scope,
			sessionId,
			operation,
		);
	}
	deliverConversationWorkChanges(link: ConversationWorkLink) {
		return workspaceStub(this.env, link).deliverConversationWorkChanges(link);
	}

	reportAgentRun(scope: WorkspaceScope, report: AgentRunReport) {
		return workspaceStub(this.env, scope).reportAgentRun(scope, report);
	}
	cancelTurn(scope: WorkspaceScope, turnId: string) {
		return workspaceStub(this.env, scope).cancelTurn(scope, turnId);
	}
	readEvents(
		scope: WorkspaceScope,
		input?: { conversationId?: string | null; after?: number; limit?: number },
	) {
		return workspaceStub(this.env, scope).readEvents(scope, input);
	}
	readLedger(
		scope: WorkspaceScope,
		conversationId: string,
		input?: { before?: number | null; limit?: number },
	) {
		return workspaceStub(this.env, scope).readLedger(
			scope,
			conversationId,
			input,
		);
	}
	listConversations(scope: WorkspaceScope) {
		return workspaceStub(this.env, scope).listConversations(scope);
	}
	listPersonSchedules(scope: WorkspaceScope, userId: string) {
		return workspaceStub(this.env, scope).listPersonSchedules(scope, userId);
	}
	cancelPersonSchedule(scope: WorkspaceScope, userId: string, id: string) {
		return workspaceStub(this.env, scope).cancelPersonSchedule(
			scope,
			userId,
			id,
		);
	}
	rebuildPersonChats(scope: WorkspaceScope, previousUserIds?: string[]) {
		return workspaceStub(this.env, scope).rebuildPersonChats(
			scope,
			previousUserIds,
		);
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
		return workspaceStub(this.env, scope).hasConversation(
			scope,
			conversationId,
		);
	}
	importExternalConversation(
		scope: WorkspaceScope,
		userId: string,
		input: ChatImportConfirmInput,
	) {
		return workspaceStub(this.env, scope).importExternalConversation(
			scope,
			userId,
			input,
		);
	}
	conversationRedirect(scope: WorkspaceScope, conversationId: string) {
		return workspaceStub(this.env, scope).conversationRedirect(
			scope,
			conversationId,
		);
	}
	moveConversation(
		scope: WorkspaceScope,
		conversationId: string,
		targetWorkspaceId: string,
	) {
		return workspaceStub(this.env, scope).moveConversation(
			scope,
			conversationId,
			targetWorkspaceId,
		);
	}
	listConversationTurnIds(scope: WorkspaceScope, conversationId: string) {
		return workspaceStub(this.env, scope).listConversationTurnIds(
			scope,
			conversationId,
		);
	}
	readTurn(scope: WorkspaceScope, turnId: string) {
		return workspaceStub(this.env, scope).readTurn(scope, turnId);
	}
	awaitTurn(scope: WorkspaceScope, turnId: string, timeoutMs: number) {
		return workspaceStub(this.env, scope).awaitTurn(scope, turnId, timeoutMs);
	}
	exportMemory(scope: WorkspaceScope) {
		return workspaceStub(this.env, scope).exportMemory(scope);
	}
	readBrief(scope: WorkspaceScope, userId?: string) {
		return workspaceStub(this.env, scope).readBrief(scope, userId);
	}
	setMemoryMode(
		scope: WorkspaceScope,
		userId: string,
		mode: import("@tedix/api-contract/schemas/memory-revision").WorkspaceMemoryMode,
	) {
		return workspaceStub(this.env, scope).setMemoryMode(scope, userId, mode);
	}
	reviewBriefMemory(
		scope: WorkspaceScope,
		revisionId: string,
		decision: "approve" | "reject",
		userId: string,
	) {
		return workspaceStub(this.env, scope).reviewBriefMemory(
			scope,
			revisionId,
			decision,
			userId,
		);
	}
	importMemoryRevisions(scope: WorkspaceScope, revisions: MemoryRevision[]) {
		return workspaceStub(this.env, scope).importMemoryRevisions(
			scope,
			revisions,
		);
	}
	exportChangeRecords(
		scope: WorkspaceScope,
		query: OsWorkspaceChangeRecordsQuery,
	): Promise<OsWorkspaceChangeRecordsExport> {
		return workspaceStub(this.env, scope).exportChangeRecords(scope, query);
	}
	readChangeRecords(scope: WorkspaceScope, query?: ChangeRecordQuery) {
		return workspaceStub(this.env, scope).readChangeRecords(scope, query);
	}
	readFileActionUndo(scope: WorkspaceScope, approvalId: string) {
		return workspaceStub(this.env, scope).readFileActionUndo(scope, approvalId);
	}

	readMessages(scope: WorkspaceScope, conversationId: string, limit?: number) {
		return workspaceStub(this.env, scope).readMessages(
			scope,
			conversationId,
			limit,
		);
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
		return workspaceStub(this.env, scope).decideApproval(scope, input);
	}
	/** WebSocket subscribe and MCP: forwarded with the scope headers set by the caller. */
	override fetch(request: Request): Promise<Response> {
		return fetchInternalWorkspace(request, this.env);
	}
}
