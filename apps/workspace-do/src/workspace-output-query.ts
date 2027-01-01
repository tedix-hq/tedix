import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	executeOutputQuery,
	updateWorkspaceOutput,
	type DocumentTransfer,
	type OutputMetadataActivity,
	type OutputQuery,
	type OutputQueryResult,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import { purgeWorkspaceDocuments } from "@tedix/db/queries/durable-sqlite/os-output-revisions";
import { setOsOutputsFolder } from "@tedix/db/queries/durable-sqlite/os-outputs";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import type { OsOutputRow } from "@tedix/db/tenant-store/outputs-schema";
import { unreferencedObjectOutputRevisions } from "@tedix/db/queries/os-workspaces/output-revision-thinning";
import type { SqlActivityRecords } from "./activity-records";
import { withWorkspaceCoreStore } from "./core-store";
import type { DocumentSave } from "./document-suggestion-follow";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { gadgetExecutionReceiptPrefix } from "./gadget-execution-archive";
import { gadgetStatePrefix } from "./gadget-state";
import type { WorkspaceStorage } from "./runtime";
import type { createWorkspaceOutputProjection } from "./workspace-output-projection";

interface Host {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly db: TenantStoreDb;
	readonly activityRecords: SqlActivityRecords;
	readonly projection: Pick<
		ReturnType<typeof createWorkspaceOutputProjection>,
		| "serializeOutput"
		| "writeOutputs"
		| "commitOutput"
		| "commitOutputFolders"
		| "published"
	>;
	bindScope(scope: WorkspaceScope): void;
	/** A person saved a file; the chat's cards follow what they decided. */
	documentSaved(
		scope: WorkspaceScope,
		save: Omit<DocumentSave, "contents"> & { revision: number },
	): void;
	initializeOutputs(scope: WorkspaceScope): Promise<void>;
	outputTransfers(): Record<string, unknown>;
}

/** The workspace document store's query RPC: reads, saves, placement plans and the permanent purge. */
export function createWorkspaceOutputQuery(host: Host) {
	async function outputQuery<K extends OutputQuery["op"]>(
		scope: WorkspaceScope,
		query: OutputQuery<K>,
	): Promise<OutputQueryResult<K>> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			await host.initializeOutputs(scope);
			const operation = query as OutputQuery;
			if (operation.op === "purge")
				return host.projection.serializeOutput(async () => {
					const receipt = host.store.get<string[] | true>(
						"output-purge-receipt",
					);
					if (receipt)
						return (receipt === true ? [] : receipt) as OutputQueryResult<K>;
					if (
						Object.keys(host.outputTransfers()).length ||
						["document-transfer-owner:", "incoming-output:"].some(
							(prefix) =>
								Array.from(host.ctx.storage.kv.list({ prefix, limit: 1 }))
									.length > 0,
						)
					)
						throw new Error(
							"Finish document transfers before purging workspace documents",
						);
					// Let a projection already writing to core finish before the caller deletes the index.
					await host.projection.published();
					const outputIds = host.ctx.storage.transactionSync(() => {
						const purgedIds = purgeWorkspaceDocuments(host.db, scope);
						host.store.delete("pending-output-projections");
						for (const [key] of host.ctx.storage.kv.list({
							prefix: "output-excerpt:",
						}))
							host.store.delete(key);
						for (const [key] of host.ctx.storage.kv.list({
							prefix: gadgetExecutionReceiptPrefix,
						}))
							host.store.delete(key);
						for (const [key] of host.ctx.storage.kv.list({
							prefix: gadgetStatePrefix,
						}))
							host.store.delete(key);
						// A retry can still clean up the images after the rows are gone.
						host.store.put("output-purge-receipt", purgedIds);
						return purgedIds;
					});
					return outputIds as OutputQueryResult<K>;
				});
			if (operation.op === "initialize")
				return "object" as OutputQueryResult<K>;
			if (operation.op === "placementPlan")
				return host.projection.writeOutputs(async () => {
					const key = `document-placement:${operation.planId}`;
					const previous = host.store.get<DocumentTransfer[]>(key) ?? [];
					if (
						operation.documents.some(
							(document) =>
								document.targetWorkspaceId !== scope.workspaceId ||
								document.sourceWorkspaceId === scope.workspaceId,
						)
					)
						throw new Error("Document placement scope mismatch");
					const documents = [
						...previous,
						...operation.documents.filter(
							(document) =>
								!previous.some((saved) => saved.outputId === document.outputId),
						),
					];
					host.store.put(key, documents);
					return documents as OutputQueryResult<K>;
				});
			if (operation.op === "resources") {
				const run = () => executeOutputQuery(host.db, scope, query);
				return operation.query.operation === "get" ||
					operation.query.operation === "find"
					? host.projection.serializeOutput(run)
					: host.projection.writeOutputs(run);
			}
			if (operation.op === "snapshot" || operation.op === "import")
				throw new Error("Use the output transfer RPC");
			if (operation.op === "setFolders") {
				return (await host.projection.commitOutputFolders(
					scope,
					operation.outputIds,
					(outputIds) => {
						const rows = setOsOutputsFolder(
							host.db,
							scope,
							outputIds,
							operation.folderPath,
						);
						for (const row of rows)
							recordMetadataActivity(
								scope,
								row,
								operation.activity ? "setFolder" : "update_metadata",
								operation.activity,
							);
						return rows;
					},
				)) as OutputQueryResult<K>;
			}
			let outputId =
				operation.op === "create"
					? operation.output.id
					: operation.op === "mergeProposal"
						? operation.proposal.documentId
						: operation.op === "revise"
							? operation.params.outputId
							: operation.op === "update" ||
								  operation.op === "delete" ||
								  operation.op === "nameRevision" ||
								  operation.op === "thin"
								? operation.outputId
								: null;
			if (operation.op === "rebody") {
				const revision = await executeOutputQuery(host.db, scope, {
					op: "revision",
					revisionId: operation.revisionId,
				});
				outputId = revision?.outputId ?? null;
			}
			// The writer knows the body's searchable text; publish it with this save.
			const excerpt =
				operation.op === "create" || operation.op === "revise"
					? operation.excerpt
					: undefined;
			const excerptRevisionId = !excerpt
				? undefined
				: operation.op === "create"
					? operation.revision.id
					: (operation as OutputQuery<"revise">).params.id;
			const write = async () => {
				if (operation.op === "update") {
					const { patch, activity } = operation;
					return host.ctx.storage.transactionSync(() =>
						updateWorkspaceOutput(
							host.db,
							scope,
							operation,
							(row, previous) => {
								const nameChanged = row.title !== previous.title;
								const metadataOperation =
									patch.status === "archived"
										? "archive"
										: patch.status === "active"
											? "restore"
											: activity && patch.folderPath !== undefined
												? "setFolder"
												: activity && patch.title !== undefined
													? "rename"
													: "update_metadata";
								recordMetadataActivity(
									scope,
									row,
									metadataOperation,
									activity,
									metadataOperation === "rename" &&
										nameChanged &&
										row.kind === "sheet"
										? previous.title
										: undefined,
								);
							},
						),
					) as OutputQueryResult<K>;
				}
				if (excerptRevisionId)
					host.store.put(`output-excerpt:${excerptRevisionId}`, excerpt);
				const authorizedQuery: OutputQuery =
					operation.op === "thin"
						? {
								...operation,
								revisionIds: await unreferencedObjectOutputRevisions(
									coreQueryDb(host.env),
									{ ...scope, outputId: operation.outputId },
									operation.revisionIds,
									operation.exportOrigin,
								),
							}
						: operation;
				const result = await executeOutputQuery(
					host.db,
					scope,
					authorizedQuery,
					operation.op === "mergeProposal" || operation.op === "rejectProposal"
						? { core: coreQueryDb(host.env), storage: host.ctx.storage }
						: undefined,
				);
				return result as OutputQueryResult<K>;
			};
			let committed = outputId
				? host.projection.commitOutput(scope, outputId, write)
				: operation.op === "rebody" || operation.op === "rejectProposal"
					? host.projection.writeOutputs(write)
					: write();
			if (operation.op === "revise") {
				const { params } = operation;
				committed = committed.then((value) => {
					const saved = value as OutputQueryResult<"revise">;
					if (
						saved.ok &&
						saved.revision.id === params.id &&
						params.createdByKind === "user" &&
						!params.agentTurnId
					)
						host.documentSaved(scope, {
							outputId: params.outputId,
							by: params.createdById,
							revision: saved.revision.revision,
						});
					return value;
				});
			}
			if (!excerptRevisionId) return committed;
			// Publishing a revision clears its text. A save that stored no revision
			// under this id is never published, so its text is cleared here.
			const dropUnsavedExcerpt = async () => {
				const saved = await executeOutputQuery(host.db, scope, {
					op: "revision",
					revisionId: excerptRevisionId,
				});
				if (!saved) host.store.delete(`output-excerpt:${excerptRevisionId}`);
			};
			try {
				const result = await committed;
				if (operation.op === "revise") {
					const revised = result as OutputQueryResult<"revise">;
					if (!revised.ok || revised.revision.id !== excerptRevisionId)
						await dropUnsavedExcerpt();
				}
				return result;
			} catch (error) {
				await dropUnsavedExcerpt();
				throw error;
			}
		});
	}

	function recordMetadataActivity(
		scope: WorkspaceScope,
		row: OsOutputRow,
		operation:
			| "archive"
			| "restore"
			| "rename"
			| "setFolder"
			| "update_metadata",
		activity: OutputMetadataActivity | undefined,
		previousTitle?: string,
	) {
		if (!row.currentRevisionId) return;
		host.activityRecords.append({
			...scope,
			kind: "run",
			id: row.id,
			revision: 1,
			actor: activity?.actor ?? { kind: "service", id: "workspace_object" },
			changeRecordId: crypto.randomUUID(),
			at: row.updatedAt,
			summary: {
				...(activity ? { title: row.title } : {}),
				...(previousTitle !== undefined ? { previousTitle } : {}),
				action: {
					resource: "outputs",
					operation,
					outcome: "applied",
					surface: activity ? "output_metadata" : "workspace_object",
					revisionId: row.currentRevisionId,
					...(activity?.traceId ? { traceId: activity.traceId } : {}),
					...(operation === "setFolder" ? { folderPath: row.folderPath } : {}),
				},
			},
		});
	}

	return { outputQuery };
}
