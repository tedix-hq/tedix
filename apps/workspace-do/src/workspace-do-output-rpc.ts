import {
	TenantStore,
	type TenantStoreImportRow,
} from "@tedix/db/tenant-store/store";
import { requireWorkspaceScope } from "@tedix/db/tenant-store/router";
import type {
	DocumentTransfer,
	DocumentTransferPackage,
	OutputQuery,
	OutputQueryResult,
	OutputTransferResult,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import type {
	SkillCollaborationOperation,
	SkillCollaborationQuery,
	SkillCollaborationResult,
} from "@tedix/db/queries/durable-sqlite/workspace-skill-collaboration";
import type { WorkspaceCurrentOutput } from "./app-output-read";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceServices } from "./workspace-do-wiring";
import type {
	SkillCollaborationMoveAction,
	SkillCollaborationMoveReport,
	SkillCollaborationWorkspaceParity,
} from "./workspace-skill-collaboration-parity";
import type { WorkspaceRecoveryDrillPhase } from "./workspace-recovery-scope";

export type OutputRpcServices = Pick<
	WorkspaceServices,
	"outputAdmin" | "outputQuery" | "skillCollaborationAdmin" | "transfers"
>;

/** The object's output, gadget and document-transfer RPC methods. */
export abstract class WorkspaceDoOutputRpc extends TenantStore<WorkspaceEnv> {
	protected abstract readonly svc: OutputRpcServices;

	/**
	 * Local demo only: seed files and fill in missing resource bindings.
	 * A restart keeps edits made in the demo.
	 */
	seedLocalDemo(
		scope: WorkspaceScope,
		tables: Record<string, TenantStoreImportRow[]>,
	): Promise<{ seeded: boolean }> {
		return this.svc.outputAdmin.seedLocalDemo(scope, tables);
	}

	rehearseStorageRecovery(
		scope: WorkspaceScope,
		phase: WorkspaceRecoveryDrillPhase,
		agentId: string,
		drillId: string,
	) {
		return this.svc.outputAdmin.rehearseStorageRecovery(
			scope,
			phase,
			agentId,
			drillId,
		);
	}

	copyGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		output: string,
	) {
		return this.svc.outputAdmin.copyGadgetExecutionOutput(
			scope,
			executionId,
			output,
		);
	}

	readGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		sha256: string,
	) {
		return this.svc.outputAdmin.readGadgetExecutionOutput(
			scope,
			executionId,
			sha256,
		);
	}

	workspaceSkillCollaboration<K extends SkillCollaborationOperation>(
		scope: WorkspaceScope,
		query: SkillCollaborationQuery<K>,
	): Promise<SkillCollaborationResult<K>> {
		return this.svc.skillCollaborationAdmin.workspaceSkillCollaboration(
			scope,
			query,
		);
	}

	moveWorkspaceSkillCollaboration(
		scope: WorkspaceScope,
		action: SkillCollaborationMoveAction,
		operatorId: string,
	): Promise<SkillCollaborationMoveReport> {
		return this.svc.skillCollaborationAdmin.moveWorkspaceSkillCollaboration(
			scope,
			action,
			operatorId,
		);
	}

	reportWorkspaceSkillCollaborationParity(
		requested: WorkspaceScope,
	): Promise<SkillCollaborationWorkspaceParity> {
		const scope = requireWorkspaceScope(requested);
		this.assertReadScope(scope);
		return this.svc.skillCollaborationAdmin.reportWorkspaceSkillCollaborationParity(
			scope,
		);
	}

	outputQuery<K extends OutputQuery["op"]>(
		scope: WorkspaceScope,
		query: OutputQuery<K>,
	): Promise<OutputQueryResult<K>> {
		return this.svc.outputQuery.outputQuery(scope, query);
	}

	/**
	 * A workspace app capability's current-revision read with its stored body
	 * verified and hydrated beside the object, so the app host does not relay
	 * the same composition through the API. Read-only; the caller authorizes.
	 */
	readCurrentWorkspaceOutput(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<WorkspaceCurrentOutput | undefined> {
		return this.svc.outputAdmin.readCurrentWorkspaceOutput(scope, outputId);
	}

	prepareDocumentTransfer(
		scope: WorkspaceScope,
		transfer: DocumentTransfer,
	): Promise<DocumentTransferPackage> {
		return this.svc.transfers.prepareDocumentTransfer(scope, transfer);
	}

	importDocumentTransfer(
		scope: WorkspaceScope,
		payload: DocumentTransferPackage,
	) {
		return this.svc.transfers.importDocumentTransfer(scope, payload);
	}

	confirmDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return this.svc.transfers.confirmDocumentTransfer(scope, transfer);
	}

	removeDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return this.svc.transfers.removeDocumentTransfer(scope, transfer);
	}

	transferOutput(
		scope: WorkspaceScope,
		outputId: string,
		targetWorkspaceId: string,
	): Promise<OutputTransferResult> {
		return this.svc.transfers.transferOutput(
			scope,
			outputId,
			targetWorkspaceId,
		);
	}

	completeOutputTransfer(
		scope: WorkspaceScope,
		outputId: string,
		transferId: string,
	) {
		return this.svc.transfers.completeOutputTransfer(
			scope,
			outputId,
			transferId,
		);
	}
}
