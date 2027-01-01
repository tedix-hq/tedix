import {
	executeWorkspaceResourceQuery,
	type ResourceQuery,
	type ResourceQueryResult,
} from "./workspace-resource-rpc";
import type { CommitCollaborationOutputParams } from "../os-workspaces/collaboration-merge";
import type { WorkspaceChangeActor } from "@tedix/api-contract/schemas/workspace-feed";
import type { OsWorkspaceScopeParams } from "../os-workspaces/workspaces";
import type {
	NewOsOutputRow,
	NewOsOutputRevisionRow,
	OsOutputRow,
	OsOutputRevisionRow,
} from "../../tenant-store/outputs-schema";
import type { TenantStoreImportBatch } from "../../tenant-store/store";
import type { TenantStoreDb } from "./tenant-store";
import {
	commitAcceptedOutputProposal,
	rejectUnappliedOutputProposal,
	type OutputProposalDecisionStore,
} from "./output-proposal-decisions";
import * as outputs from "./os-outputs";
import * as revisions from "./os-output-revisions";
import * as folders from "./os-output-folders";

export type OutputTransferSnapshot = revisions.OutputTransferSnapshot;
export type OutputTransferResult =
	| { ok: true; output: NonNullable<OutputQueryResults["get"]> }
	| { ok: false; reason: "not_found" | "conflict" };

export interface DocumentTransfer {
	transferId: string;
	outputId: string;
	sourceWorkspaceId: string;
	targetWorkspaceId: string;
}

export interface DocumentTransferPackage {
	completed?: boolean;
	transfer: DocumentTransfer;
	snapshot: OutputTransferSnapshot;
	batches: TenantStoreImportBatch[];
}

export interface DocumentTransferRuntime {
	prepareDocumentTransfer(
		scope: OsWorkspaceScopeParams,
		transfer: DocumentTransfer,
	): Promise<DocumentTransferPackage>;
	importDocumentTransfer(
		scope: OsWorkspaceScopeParams,
		payload: DocumentTransferPackage,
	): Promise<void>;
	confirmDocumentTransfer(
		scope: OsWorkspaceScopeParams,
		transfer: DocumentTransfer,
	): Promise<OutputTransferSnapshot>;
	removeDocumentTransfer(
		scope: OsWorkspaceScopeParams,
		transfer: DocumentTransfer,
	): Promise<void>;
}

export type OutputMetadataActivity = {
	actor: WorkspaceChangeActor;
	/** The agent turn on whose behalf the API applied the write. */
	traceId?: string;
};

export interface OutputQueryInputs {
	resources: { query: ResourceQuery };
	purge: unknown;
	initialize: unknown;
	placementPlan: { planId: string; documents: DocumentTransfer[] };
	snapshot: { outputId: string };
	import: { snapshot: OutputTransferSnapshot };
	list: { options?: outputs.ListOsOutputsOptions };
	listSummaries: { options?: outputs.ListWorkspaceOutputSummariesOptions };
	activeSheet: { title: string };
	get: { outputId: string; hideRemovedFile?: boolean };
	current: { outputId: string };
	revision: { revisionId: string };
	revisionByNumber: { outputId: string; revision: number };
	history: {
		outputId: string;
		options?: { limit?: number; beforeRevision?: number; namedOnly?: boolean };
	};
	nameRevision: { outputId: string; revisionId: string; name: string };
	/** `excerpt` is the searchable text of the body, published with the save. */
	create: {
		output: NewOsOutputRow;
		revision: NewOsOutputRevisionRow;
		excerpt?: string;
	};
	revise: { params: revisions.CreateOsOutputRevisionParams; excerpt?: string };
	mergeProposal: CommitCollaborationOutputParams;
	rejectProposal: Parameters<typeof rejectUnappliedOutputProposal>[3];
	thin: Parameters<typeof revisions.thinOsOutputRevisions>[2] & {
		/** Origin of export links, for the core reference recheck before deletion. */
		exportOrigin: string;
	};
	bodyReferences: { bodyKeys: string[] };
	rebody: {
		revisionId: string;
		previousSha256: string;
		bodyR2Key: string;
		contentSha256: string;
		contentBytes: number;
	};
	update: {
		outputId: string;
		patch: outputs.UpdateOsOutputPatch;
		expectedActive?: outputs.ExpectedActiveOutput;
		expectedArchived?: outputs.ExpectedArchivedOutput;
		activity?: OutputMetadataActivity;
	};
	setFolders: {
		outputIds: string[];
		folderPath: string | null;
		activity?: OutputMetadataActivity;
	};
	delete: { outputId: string };
	folders: unknown;
	renameFolder: { from: string; to: string };
	deleteFolder: { path: string };
}

export interface OutputQueryResults {
	resources: ResourceQueryResult;
	purge: ReturnType<typeof revisions.purgeWorkspaceDocuments>;
	initialize: "object";
	placementPlan: DocumentTransfer[];
	snapshot: Awaited<ReturnType<typeof revisions.snapshotOutput>>;
	import: Awaited<ReturnType<typeof revisions.importOutput>>;
	list: Awaited<ReturnType<typeof outputs.listOsOutputs>>;
	listSummaries: ReturnType<typeof outputs.listWorkspaceOutputSummaries>;
	activeSheet: Awaited<ReturnType<typeof outputs.getActiveSheetByTitle>>;
	get: Awaited<ReturnType<typeof outputs.getOsOutput>>;
	current: { output: OsOutputRow; revision: OsOutputRevisionRow } | undefined;
	revision: Awaited<ReturnType<typeof revisions.getOsOutputRevision>>;
	revisionByNumber: Awaited<
		ReturnType<typeof revisions.getOsOutputRevisionByNumber>
	>;
	history: Awaited<ReturnType<typeof revisions.listOsOutputRevisions>>;
	nameRevision: boolean;
	create: Awaited<ReturnType<typeof outputs.createOsOutput>>;
	revise: revisions.CreateOsOutputRevisionResult;
	mergeProposal: Awaited<ReturnType<typeof commitAcceptedOutputProposal>>;
	rejectProposal: Awaited<ReturnType<typeof rejectUnappliedOutputProposal>>;
	thin: string[];
	bodyReferences: string[];
	rebody: boolean;
	update: Awaited<ReturnType<typeof outputs.updateOsOutput>>;
	setFolders: { rows: OsOutputRow[]; moving: string[] };
	delete: Awaited<ReturnType<typeof outputs.deleteOsOutput>>;
	folders: string[];
	renameFolder: ReturnType<typeof folders.renameOsOutputFolder>;
	deleteFolder: number;
}

export type OutputOperation = keyof OutputQueryInputs;
export type OutputQuery<K extends OutputOperation = OutputOperation> = {
	[P in K]: { op: P } & OutputQueryInputs[P];
}[K];
export type OutputQueryResult<K extends OutputOperation = OutputOperation> =
	OutputQueryResults[K];

export interface WorkspaceOutputRuntime {
	transferOutput(
		scope: OsWorkspaceScopeParams,
		outputId: string,
		targetWorkspaceId: string,
	): Promise<OutputTransferResult>;
	refreshOutputProjection(
		scope: OsWorkspaceScopeParams,
		outputId: string,
	): Promise<void>;
	outputQuery<K extends OutputOperation>(
		scope: OsWorkspaceScopeParams,
		query: OutputQuery<K>,
	): Promise<OutputQueryResult<K>>;
}

/** Synchronous so the owner can commit metadata and its activity record together. */
export function updateWorkspaceOutput(
	db: TenantStoreDb,
	scope: OsWorkspaceScopeParams,
	query: OutputQuery<"update">,
	onUpdated?: (row: OsOutputRow, previous: OsOutputRow) => void,
): OutputQueryResult<"update"> {
	const params = {
		organizationId: scope.organizationId,
		outputId: query.outputId,
	};
	const previous = outputs.getOsOutput(db, params);
	if (
		(previous && previous.workspaceId !== scope.workspaceId) ||
		(query.patch.workspaceId && query.patch.workspaceId !== scope.workspaceId)
	)
		throw new Error("Moving a workspace output requires an explicit transfer");
	if (!previous) return undefined;
	const row = outputs.updateOsOutput(
		db,
		params,
		query.patch,
		query.expectedActive,
		query.expectedArchived,
	);
	if (row) onUpdated?.(row, previous);
	return row;
}

/** Internal storage RPC. The API authorizes the caller; this boundary fences every row to its object. */
export async function executeOutputQuery<K extends OutputOperation>(
	db: TenantStoreDb,
	scope: OsWorkspaceScopeParams,
	query: OutputQuery<K>,
	proposalStore?: OutputProposalDecisionStore,
): Promise<OutputQueryResult<K>> {
	return execute(db, scope, query as OutputQuery, proposalStore) as Promise<
		OutputQueryResult<K>
	>;
}

async function execute(
	db: TenantStoreDb,
	scope: OsWorkspaceScopeParams,
	query: OutputQuery,
	proposalStore?: OutputProposalDecisionStore,
): Promise<OutputQueryResult> {
	const owned = async (outputId: string, hideRemovedFile = false) => {
		const row = await outputs.getOsOutput(db, {
			organizationId: scope.organizationId,
			outputId,
			hideRemovedFile,
		});
		if (row && row.workspaceId !== scope.workspaceId)
			throw new Error("Output is outside this workspace");
		return row;
	};
	const params = (outputId: string) => ({
		organizationId: scope.organizationId,
		outputId,
	});
	switch (query.op) {
		case "purge":
			return revisions.purgeWorkspaceDocuments(db, scope);
		case "resources":
			return executeWorkspaceResourceQuery(db, scope, query.query);
		case "placementPlan":
		case "initialize":
			throw new Error("Workspace authority requires the shared inventory");
		case "snapshot":
			if (!(await owned(query.outputId))) return undefined;
			return revisions.snapshotOutput(db, params(query.outputId));
		case "import":
			if (
				query.snapshot.output.organizationId !== scope.organizationId ||
				query.snapshot.output.workspaceId !== scope.workspaceId
			)
				throw new Error("Output transfer scope mismatch");
			return revisions.importOutput(db, query.snapshot);
		case "activeSheet":
			return outputs.getActiveSheetByTitle(db, {
				...scope,
				title: query.title,
			});
		case "list":
			return outputs.listOsOutputs(
				db,
				scope.organizationId,
				{ userIds: [], workspaceIds: [scope.workspaceId] },
				{ ...query.options, workspaceId: scope.workspaceId },
			);
		case "listSummaries":
			return outputs.listWorkspaceOutputSummaries(db, scope, query.options);
		case "get":
			return owned(query.outputId, query.hideRemovedFile);
		case "current": {
			const output = await outputs.getOsOutput(db, {
				...params(query.outputId),
				hideRemovedFile: true,
			});
			if (
				!output?.currentRevisionId ||
				output.workspaceId !== scope.workspaceId ||
				output.status !== "active"
			)
				return undefined;
			const revision = await revisions.getOsOutputRevision(db, {
				organizationId: scope.organizationId,
				revisionId: output.currentRevisionId,
			});
			if (!revision || revision.outputId !== output.id) return undefined;
			return { output, revision };
		}
		case "revision": {
			const revision = await revisions.getOsOutputRevision(db, {
				organizationId: scope.organizationId,
				revisionId: query.revisionId,
			});
			if (revision && !(await owned(revision.outputId))) return undefined;
			return revision;
		}
		case "revisionByNumber":
			if (!(await owned(query.outputId))) return undefined;
			return revisions.getOsOutputRevisionByNumber(db, {
				...params(query.outputId),
				revision: query.revision,
			});
		case "history":
			if (!(await owned(query.outputId))) return [];
			return revisions.listOsOutputRevisions(
				db,
				params(query.outputId),
				query.options,
			);
		case "nameRevision": {
			const output = await owned(query.outputId);
			if (output?.kind !== "sheet" || output.status !== "active") return false;
			return revisions.nameOsOutputRevision(db, {
				...params(query.outputId),
				revisionId: query.revisionId,
				name: query.name,
			});
		}
		case "create":
			if (
				query.output.organizationId !== scope.organizationId ||
				query.output.workspaceId !== scope.workspaceId ||
				query.revision.organizationId !== scope.organizationId ||
				query.revision.outputId !== query.output.id
			)
				throw new Error("Output create scope mismatch");
			return outputs.createOsOutput(db, query.output, query.revision);
		case "mergeProposal":
			if (!proposalStore) throw new Error("Missing output proposal store");
			return commitAcceptedOutputProposal(db, scope, proposalStore, query);
		case "rejectProposal":
			if (!proposalStore) throw new Error("Missing output proposal store");
			return rejectUnappliedOutputProposal(db, scope, proposalStore, query);
		case "revise":
			if (query.params.organizationId !== scope.organizationId)
				throw new Error("Output revision scope mismatch");
			await owned(query.params.outputId);
			return revisions.createOsOutputRevision(db, query.params);
		case "thin":
			await owned(query.outputId);
			return revisions.thinOsOutputRevisions(db, scope, query);
		case "bodyReferences":
			return [
				...(await revisions.referencedOutputBodyKeys(
					db,
					scope,
					query.bodyKeys,
				)),
			];
		case "rebody": {
			const revision = await revisions.getOsOutputRevision(db, {
				organizationId: scope.organizationId,
				revisionId: query.revisionId,
			});
			if (!revision || !(await owned(revision.outputId))) return false;
			return revisions.replaceOsOutputRevisionBody(db, {
				organizationId: scope.organizationId,
				revisionId: query.revisionId,
				previousSha256: query.previousSha256,
				bodyR2Key: query.bodyR2Key,
				contentSha256: query.contentSha256,
				contentBytes: query.contentBytes,
			});
		}
		case "update":
			return updateWorkspaceOutput(db, scope, query);
		case "setFolders":
			return {
				rows: outputs.setOsOutputsFolder(
					db,
					scope,
					query.outputIds,
					query.folderPath,
				),
				moving: [],
			};
		case "delete":
			await owned(query.outputId);
			return outputs.deleteOsOutput(db, params(query.outputId));
		case "folders":
			return folders.listOsOutputFolders(db, scope);
		case "renameFolder":
			return folders.renameOsOutputFolder(db, scope, query.from, query.to);
		case "deleteFolder":
			return folders.deleteOsOutputFolder(db, scope, query.path);
	}
}
