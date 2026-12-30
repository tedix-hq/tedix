import { DatabaseSync } from "node:sqlite";
import { and, eq } from "drizzle-orm";
import { env } from "cloudflare:workers";
import { onTestFinished } from "vite-plus/test";
import { executeCoreSkillCollaboration } from "@tedix/db/queries/os-workspaces/skill-collaboration";
import type { WorkspaceSkillCollaborationRuntime } from "@tedix/db/queries/os-workspaces/skill-collaboration-rpc";
import type { DbQueryClient } from "@tedix/db/query-client";
import { coreStore } from "@tedix/db/core-store/client-kind";
import { createDurableSqliteFixture } from "@tedix/db/test/durable-sqlite-fixture";
import { createTenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import { purgeWorkspaceDocuments } from "@tedix/db/queries/durable-sqlite/os-output-revisions";
import {
	executeOutputQuery,
	type WorkspaceOutputRuntime,
	type OutputQueryResult,
	type DocumentTransfer,
	type DocumentTransferRuntime,
	type DocumentTransferPackage,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import {
	getWorkspaceOutputLocation,
	retireWorkspaceOutputIndex,
} from "@tedix/db/queries/workspace-feed/read";
import { publishOutputProjection } from "@tedix/db/queries/workspace-feed/output-publication";
import { publishWorkspaceChange } from "../src/services/workspace-feed";
import { continuesOutputAutosaveBurst } from "@tedix/api-contract/utils/os-output-autosave";
import { repointDocumentTransferIndex } from "@tedix/db/queries/workspace-feed/document-transfer";
import {
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import {
	osOutputs,
	osOutputRevisions,
} from "@tedix/db/tenant-store/outputs-schema";
import { schemaDdl } from "@tedix/db/test/schema-ddl";

import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { initializeWorkspaceDirectory } from "@tedix/db/queries/durable-sqlite/os-outputs";

export function workspaceOutputFixture(
	core: DbQueryClient,
	options: { uninitialized?: boolean } = {},
) {
	if (coreStore(core) !== "postgres")
		throw new Error("Workspace output tests require a Postgres core store");
	const objectSql = new DatabaseSync(":memory:");
	objectSql.exec("CREATE TABLE organizations(id TEXT PRIMARY KEY)");
	objectSql.exec(
		schemaDdl(osWorkspaces, osOutputs, osOutputRevisions, osWorkspaceResources),
	);
	const objectStorage = createDurableSqliteFixture(objectSql);
	const tenant = createTenantStoreDb(objectStorage);
	const state = { active: true };
	const owns = async (scope: { organizationId: string; workspaceId: string }) =>
		state.active &&
		(!options.uninitialized ||
			Boolean(
				objectSql
					.prepare(
						"SELECT 1 FROM os_workspaces WHERE organization_id = ? AND id = ?",
					)
					.get(scope.organizationId, scope.workspaceId),
			));
	const initialize = async (scope: {
		organizationId: string;
		workspaceId: string;
	}) => {
		if (!state.active) throw new Error("Workspace store is unavailable");
		if (await owns(scope)) return;
		const workspace = await getOsWorkspace(core, scope);
		if (!workspace) throw new Error("Workspace directory is missing");
		initializeWorkspaceDirectory(tenant, workspace);
	};
	const plans = new Map<string, DocumentTransfer[]>();
	const excerpts = new Map<string, string>();
	const transfers = new Map<string, DocumentTransferPackage>();
	const purgeReceipts = new Map<string, string[]>();
	const runtime: WorkspaceOutputRuntime &
		DocumentTransferRuntime &
		WorkspaceSkillCollaborationRuntime = {
		workspaceSkillCollaboration: (scope, query) =>
			executeCoreSkillCollaboration(core, scope, query),
		async prepareDocumentTransfer(scope, transfer) {
			await initialize(scope);
			const key = `${scope.organizationId}:${transfer.transferId}`;
			const saved = transfers.get(key);
			if (saved) {
				if (JSON.stringify(saved.transfer) !== JSON.stringify(transfer))
					throw new Error("Document transfer receipt conflicts");
				return saved;
			}
			if (
				!transfer.transferId ||
				scope.workspaceId !== transfer.sourceWorkspaceId ||
				scope.workspaceId === transfer.targetWorkspaceId ||
				!(await owns(scope))
			)
				throw new Error("Invalid document transfer scope");
			const snapshot = await executeOutputQuery(tenant, scope, {
				op: "snapshot",
				outputId: transfer.outputId,
			});
			if (!snapshot) throw new Error("Document transfer source not found");
			if (
				!snapshot.revisions.length ||
				snapshot.revisions.some((row) => !row.bodyR2Key)
			)
				throw new Error("Document transfer requires R2 revisions");
			const payload = {
				transfer,
				snapshot: {
					...snapshot,
					output: {
						...snapshot.output,
						workspaceId: transfer.targetWorkspaceId,
					},
				},
				batches: [],
			};
			transfers.set(key, payload);
			return payload;
		},
		async importDocumentTransfer(scope, payload) {
			await initialize(scope);
			if (
				scope.organizationId !== payload.snapshot.output.organizationId ||
				scope.workspaceId !== payload.transfer.targetWorkspaceId ||
				!(await owns(scope))
			)
				throw new Error("Invalid document transfer scope");
			// This fixture keeps all workspace objects in one database, so moving
			// the row preserves the immutable revisions without copying them.
			await tenant
				.update(osOutputs)
				.set({ workspaceId: scope.workspaceId })
				.where(
					and(
						eq(osOutputs.organizationId, scope.organizationId),
						eq(osOutputs.id, payload.transfer.outputId),
					),
				);
		},
		async confirmDocumentTransfer(scope, transfer) {
			const snapshot = await executeOutputQuery(tenant, scope, {
				op: "snapshot",
				outputId: transfer.outputId,
			});
			if (!snapshot) throw new Error("Document transfer destination not found");
			return snapshot;
		},
		async removeDocumentTransfer(scope, transfer) {
			const payload = transfers.get(
				`${scope.organizationId}:${transfer.transferId}`,
			);
			if (!payload) throw new Error("Document transfer receipt not found");
			payload.completed = true;
		},
		async transferOutput(scope, outputId, targetWorkspaceId) {
			const output = await executeOutputQuery(tenant, scope, {
				op: "get",
				outputId,
			});
			if (!output) return { ok: false, reason: "not_found" };
			if (scope.workspaceId === targetWorkspaceId) return { ok: true, output };
			const transfer = {
				transferId: crypto.randomUUID(),
				outputId,
				sourceWorkspaceId: scope.workspaceId,
				targetWorkspaceId,
			};
			const target = {
				organizationId: scope.organizationId,
				workspaceId: targetWorkspaceId,
			};
			const payload = await runtime.prepareDocumentTransfer(scope, transfer);
			await runtime.importDocumentTransfer(target, payload);
			await repointDocumentTransferIndex(core, scope.organizationId, payload);
			await runtime.removeDocumentTransfer(scope, transfer);
			const confirmed = await runtime.confirmDocumentTransfer(target, transfer);
			return { ok: true, output: confirmed.output };
		},
		outputQuery: async (scope, query) => {
			objectSql
				.prepare("INSERT OR IGNORE INTO organizations VALUES (?)")
				.run(scope.organizationId);
			if (!state.active) throw new Error("Workspace store is unavailable");
			if (query.op === "initialize" || !(await owns(scope))) {
				const workspace = await getOsWorkspace(core, scope);
				if (!workspace) throw new Error("Workspace directory is missing");
				initializeWorkspaceDirectory(tenant, workspace);
			}
			if (query.op === "initialize")
				return "object" as OutputQueryResult<typeof query.op>;
			if (query.op === "purge") {
				const key = JSON.stringify([scope.organizationId, scope.workspaceId]);
				let outputIds = purgeReceipts.get(key);
				if (!outputIds) {
					// Like the workspace object, keep the IDs after deleting the rows.
					outputIds = objectStorage.transactionSync(() =>
						purgeWorkspaceDocuments(tenant, scope),
					);
					purgeReceipts.set(key, outputIds);
				}
				return [...outputIds] as OutputQueryResult<typeof query.op>;
			}
			if (query.op === "placementPlan") {
				const key = `${scope.organizationId}:${scope.workspaceId}:${query.planId}`;
				const documents = [...(plans.get(key) ?? [])];
				for (const document of query.documents) {
					if (
						document.targetWorkspaceId !== scope.workspaceId ||
						document.sourceWorkspaceId === scope.workspaceId
					)
						throw new Error("Invalid document placement scope");
					if (!documents.some((saved) => saved.outputId === document.outputId))
						documents.push(document);
				}
				plans.set(key, documents);
				return documents as OutputQueryResult<typeof query.op>;
			}
			if (query.op === "resources") {
				// Older fixtures model an already initialized owner without its directory row.
				if (!options.uninitialized) {
					const workspace = await getOsWorkspace(core, scope);
					if (workspace) initializeWorkspaceDirectory(tenant, workspace);
				}
			}
			// Like the workspace object, publish the writer's excerpt with the save.
			if (query.op === "create" && query.excerpt)
				excerpts.set(query.revision.id, query.excerpt);
			if (query.op === "revise" && query.excerpt)
				excerpts.set(query.params.id, query.excerpt);
			const result = await executeOutputQuery(tenant, scope, query, {
				core,
				storage: objectStorage,
			});
			if (query.op === "revise")
				await runtime.refreshOutputProjection(scope, query.params.outputId);
			if (query.op === "update") {
				await runtime.refreshOutputProjection(scope, query.outputId);
				const row = result as OutputQueryResult<"update">;
				if (row?.currentRevisionId && query.patch.status && query.activity)
					await publishWorkspaceChange(
						{ db: core },
						{
							...scope,
							kind: "run",
							id: row.id,
							revision: 1,
							actor: query.activity.actor,
							changeRecordId: crypto.randomUUID(),
							at: row.updatedAt,
							summary: {
								title: row.title,
								action: {
									resource: "outputs",
									operation:
										query.patch.status === "archived" ? "archive" : "restore",
									outcome: "applied",
									surface: "output_metadata",
									revisionId: row.currentRevisionId,
								},
							},
						},
					);
			}
			return result;
		},
		refreshOutputProjection: async (scope, outputId) => {
			const output = await executeOutputQuery(tenant, scope, {
				op: "get",
				outputId,
			});
			if (!output) {
				const params = { organizationId: scope.organizationId, outputId };
				const indexed = await getWorkspaceOutputLocation(core, params);
				if (indexed?.workspaceId === scope.workspaceId)
					await retireWorkspaceOutputIndex(core, params);
				return;
			}
			if (!output.currentRevisionId) return;
			const revision = await executeOutputQuery(tenant, scope, {
				op: "revision",
				revisionId: output.currentRevisionId,
			});
			if (!revision) return;
			const [previous] = await executeOutputQuery(tenant, scope, {
				op: "history",
				outputId,
				options: { limit: 1, beforeRevision: revision.revision },
			});
			await publishOutputProjection(core, output, revision, {
				continuesBurst: continuesOutputAutosaveBurst(previous, revision),
				excerpt: excerpts.get(revision.id),
			});
		},
	};
	const bindings = env as unknown as {
		WORKSPACE_RUNTIME?: WorkspaceOutputRuntime;
	};
	bindings.WORKSPACE_RUNTIME = runtime;
	onTestFinished(() => {
		objectSql.close();
		delete bindings.WORKSPACE_RUNTIME;
	});
	return { objectSql, tenant, runtime, state };
}
