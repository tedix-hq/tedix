import type { WorkspaceRpc } from "./workspace-rpc";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { withWorkspaceCoreStore } from "./core-store";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import {
	executeOutputQuery,
	type OutputQueryResult,
	type OutputTransferResult,
	type DocumentTransfer,
	type DocumentTransferPackage,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import { getWorkspaceOutputIndexRevision } from "@tedix/db/queries/workspace-feed/read";
import { publishOutputProjection } from "@tedix/db/queries/workspace-feed/output-publication";
import { repointDocumentTransferIndex } from "@tedix/db/queries/workspace-feed/document-transfer";
import { continuesOutputAutosaveBurst } from "@tedix/api-contract/utils/os-output-autosave";
import type {
	TenantStoreImportBatch,
	TenantStoreImportRow,
} from "@tedix/db/tenant-store/store";
import { tenantStoreName } from "@tedix/db/tenant-store/router";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";

interface PendingOutputTransfer {
	scope: WorkspaceScope;
	targetWorkspaceId: string;
	transferId: string;
}

interface DocumentTransferReceipt {
	transfer: DocumentTransfer;
	snapshot: DocumentTransferPackage["snapshot"];
	payloadSha256: string;
}

function sameDocumentTransfer(a: DocumentTransfer, b: DocumentTransfer) {
	return (
		a.transferId === b.transferId &&
		a.outputId === b.outputId &&
		a.sourceWorkspaceId === b.sourceWorkspaceId &&
		a.targetWorkspaceId === b.targetWorkspaceId
	);
}

interface Host {
	readonly store: WorkspaceStorage;
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	bindScope(scope: WorkspaceScope): void;
	readonly db: TenantStoreDb;
	scheduleAlarm(due: number): Promise<void>;
	readonly keepaliveMs: number;

	initializeOutputs(scope: WorkspaceScope): Promise<void>;
	writeOutputs<T>(write: () => Promise<T>): Promise<T>;
	serializeOutput<T>(operation: () => Promise<T>): Promise<T>;
	pendingOutputProjections(): Record<
		string,
		{ scope: WorkspaceScope; generation: string }
	>;
	importRowsSync(scope: WorkspaceScope, batch: TenantStoreImportBatch): void;
	published(): Promise<void>;
}

export function createWorkspaceOutputTransfers(host: Host) {
	const inflightTransfers = new Map<
		string,
		Promise<NonNullable<OutputQueryResult<"get">>>
	>();

	function outputTransfers() {
		return (
			host.store.get<Record<string, PendingOutputTransfer>>(
				"output-transfers",
			) ?? {}
		);
	}

	async function prepareDocumentTransfer(
		scope: WorkspaceScope,
		transfer: DocumentTransfer,
	): Promise<DocumentTransferPackage> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			await host.initializeOutputs(scope);
			return host.writeOutputs(async () => {
				if (
					!transfer.transferId.trim() ||
					transfer.sourceWorkspaceId !== scope.workspaceId ||
					transfer.targetWorkspaceId === scope.workspaceId
				)
					throw new Error("Invalid document transfer scope");
				const key = `document-transfer:${transfer.transferId}`;
				const saved = host.store.get<DocumentTransferPackage>(key);
				if (saved) {
					if (!sameDocumentTransfer(saved.transfer, transfer))
						throw new Error("Document transfer id conflicts with its receipt");
					return host.store.get(
						`document-transfer-removed:${transfer.transferId}`,
					)
						? { ...saved, completed: true }
						: saved;
				}
				if (
					host.store.get(`document-transfer-owner:${transfer.outputId}`) ||
					(outputTransfers()[transfer.outputId] &&
						outputTransfers()[transfer.outputId]!.transferId !==
							transfer.transferId) ||
					host.store.get(`incoming-output:${transfer.outputId}`)
				)
					throw new Error("Output transfer already in progress");
				const snapshot = await executeOutputQuery(host.db, scope, {
					op: "snapshot",
					outputId: transfer.outputId,
				});
				if (!snapshot) throw new Error("Document transfer source not found");
				if (
					!snapshot.revisions.length ||
					!snapshot.revisions.some(
						(row) => row.id === snapshot.output.currentRevisionId,
					) ||
					snapshot.revisions.some((row) => !row.bodyR2Key)
				)
					throw new Error(
						"Document transfer requires all revision bodies in R2",
					);
				const outputRows = host.store
					.exec<TenantStoreImportRow>(
						"SELECT * FROM os_outputs WHERE id = ?",
						transfer.outputId,
					)
					.map((row) => ({ ...row, workspace_id: transfer.targetWorkspaceId }));
				const revisions = host.store.exec<TenantStoreImportRow>(
					"SELECT * FROM os_output_revisions WHERE output_id = ? ORDER BY revision",
					transfer.outputId,
				);
				const batches: DocumentTransferPackage["batches"] = [];
				for (const [table, rows] of [
					["os_outputs", outputRows],
					["os_output_revisions", revisions],
				] as const)
					for (let offset = 0; offset < rows.length; offset += 1000)
						batches.push({
							batchId: `document-transfer:${transfer.transferId}:${table}:${offset}`,
							table,
							rows: rows.slice(offset, offset + 1000),
						});
				const payload = {
					transfer,
					snapshot: {
						...snapshot,
						output: {
							...snapshot.output,
							workspaceId: transfer.targetWorkspaceId,
						},
					},
					batches,
				};
				host.ctx.storage.transactionSync(() => {
					host.store.put(key, payload);
					host.store.put(
						`document-transfer-owner:${transfer.outputId}`,
						transfer.transferId,
					);
				});
				return payload;
			});
		});
	}

	async function importDocumentTransfer(
		scope: WorkspaceScope,
		payload: DocumentTransferPackage,
	) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			await host.initializeOutputs(scope);
			return host.writeOutputs(async () => {
				const { transfer, snapshot, batches } = payload;
				if (
					transfer.targetWorkspaceId !== scope.workspaceId ||
					snapshot.output.workspaceId !== scope.workspaceId ||
					snapshot.output.organizationId !== scope.organizationId ||
					snapshot.output.id !== transfer.outputId
				)
					throw new Error("Document transfer scope mismatch");
				const key = `document-transfer-import:${transfer.transferId}`;
				const payloadSha256 = await sha256Hex(JSON.stringify(payload));
				const receipt = { transfer, snapshot, payloadSha256 };
				const saved = host.store.get<DocumentTransferReceipt>(key);
				if (saved) {
					if (saved.payloadSha256 !== payloadSha256)
						throw new Error("Document transfer id conflicts with its receipt");
					return;
				}
				if (
					host.store.get(`incoming-output:${transfer.outputId}`) ||
					host.store.get(`document-transfer-owner:${transfer.outputId}`) ||
					outputTransfers()[transfer.outputId]
				)
					throw new Error("Output transfer already in progress");
				host.ctx.storage.transactionSync(() => {
					for (const batch of batches) {
						if (
							!["os_outputs", "os_output_revisions"].includes(batch.table) ||
							!batch.batchId.startsWith(
								`document-transfer:${transfer.transferId}:`,
							)
						)
							throw new Error("Invalid document transfer batch");
						host.importRowsSync(scope, batch);
					}
					host.store.put(
						`incoming-output:${transfer.outputId}`,
						transfer.transferId,
					);
					host.store.delete(`transferred-output:${transfer.outputId}`);
					host.store.put(key, receipt);
				});
			});
		});
	}

	async function confirmDocumentTransfer(
		scope: WorkspaceScope,
		transfer: DocumentTransfer,
	) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			await host.initializeOutputs(scope);
			const saved = host.store.get<DocumentTransferReceipt>(
				`document-transfer-import:${transfer.transferId}`,
			);
			if (!saved || !sameDocumentTransfer(saved.transfer, transfer))
				throw new Error("Document transfer is not confirmed");
			const current = await executeOutputQuery(host.db, scope, {
				op: "snapshot",
				outputId: transfer.outputId,
			});
			if (JSON.stringify(current) !== JSON.stringify(saved.snapshot))
				throw new Error("Document transfer destination changed after import");
			return saved.snapshot;
		});
	}

	async function removeDocumentTransfer(
		scope: WorkspaceScope,
		transfer: DocumentTransfer,
	) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			await host.initializeOutputs(scope);
			const saved = host.store.get<DocumentTransferPackage>(
				`document-transfer:${transfer.transferId}`,
			);
			if (!saved || !sameDocumentTransfer(saved.transfer, transfer))
				throw new Error("Document transfer source receipt mismatch");
			const target = {
				organizationId: scope.organizationId,
				workspaceId: transfer.targetWorkspaceId,
			};
			const destination = durableObjectStubByName(
				host.env.WORKSPACE,
				host.env,
				tenantStoreName(target),
			) as unknown as WorkspaceRpc;
			if (host.store.get(`document-transfer-removed:${transfer.transferId}`)) {
				await destination.completeOutputTransfer(
					target,
					transfer.outputId,
					transfer.transferId,
				);
				return;
			}
			const confirmed = await destination.confirmDocumentTransfer(
				target,
				transfer,
			);
			if (JSON.stringify(confirmed) !== JSON.stringify(saved.snapshot))
				throw new Error("Document transfer confirmation mismatch");
			for (const revision of confirmed.revisions) {
				const indexed = await getWorkspaceOutputIndexRevision(
					coreQueryDb(host.env),
					{ organizationId: scope.organizationId, revisionId: revision.id },
				);
				if (indexed?.workspaceId !== target.workspaceId)
					throw new Error("Document transfer index is not repointed");
			}
			await host.serializeOutput(async () => {
				if (
					!host.store.get(`document-transfer-removed:${transfer.transferId}`)
				) {
					if (
						host.store.get(`document-transfer-owner:${transfer.outputId}`) !==
						transfer.transferId
					)
						throw new Error("Document transfer source owner changed");
					host.ctx.storage.transactionSync(() => {
						host.store.run(
							"DELETE FROM os_output_revisions WHERE output_id = ?",
							transfer.outputId,
						);
						host.store.run(
							"DELETE FROM os_outputs WHERE id = ?",
							transfer.outputId,
						);
						host.store.put(`transferred-output:${transfer.outputId}`, true);
						host.store.delete(`document-transfer-owner:${transfer.outputId}`);
						const projections = host.pendingOutputProjections();
						delete projections[transfer.outputId];
						host.store.put("pending-output-projections", projections);
						host.store.put(
							`document-transfer-removed:${transfer.transferId}`,
							true,
						);
						host.store.put(`document-transfer:${transfer.transferId}`, {
							...saved,
							batches: [],
						});
					});
				}
			});
			await destination.completeOutputTransfer(
				target,
				transfer.outputId,
				transfer.transferId,
			);
		});
	}

	async function transferOutput(
		scope: WorkspaceScope,
		outputId: string,
		targetWorkspaceId: string,
	): Promise<OutputTransferResult> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			await host.initializeOutputs(scope);
			if (scope.workspaceId === targetWorkspaceId) {
				const output = await executeOutputQuery(host.db, scope, {
					op: "get",
					outputId,
				});
				return output
					? { ok: true, output }
					: { ok: false, reason: "not_found" };
			}
			const prepared = await host.writeOutputs(async () => {
				let pending = outputTransfers()[outputId];
				const owner = host.store.get<string>(
					`document-transfer-owner:${outputId}`,
				);
				if (
					(pending && pending.targetWorkspaceId !== targetWorkspaceId) ||
					(owner && owner !== pending?.transferId) ||
					host.store.get(`incoming-output:${outputId}`)
				)
					return { ok: false as const, reason: "conflict" as const };
				if (!pending) {
					const snapshot = await executeOutputQuery(host.db, scope, {
						op: "snapshot",
						outputId,
					});
					if (!snapshot)
						return { ok: false as const, reason: "not_found" as const };
					pending = {
						scope,
						targetWorkspaceId,
						transferId: crypto.randomUUID(),
					};
					await host.scheduleAlarm(Date.now() + host.keepaliveMs);
					host.store.put("output-transfers", {
						...outputTransfers(),
						[outputId]: pending,
					});
				}
				// A publish already running must land before the index is repointed;
				// later ones skip a file that is moving.
				await host.published();
				return { pending };
			});
			if (!prepared.pending) return prepared;
			return {
				ok: true,
				output: await runOutputTransfer(outputId, prepared.pending),
			};
		});
	}

	function runOutputTransfer(outputId: string, pending: PendingOutputTransfer) {
		const running = inflightTransfers.get(outputId);
		if (running) return running;
		const next = finishOutputTransfer(outputId, pending).finally(() =>
			inflightTransfers.delete(outputId),
		);
		inflightTransfers.set(outputId, next);
		return next;
	}

	async function finishOutputTransfer(
		outputId: string,
		pending: PendingOutputTransfer,
	) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			const target = {
				organizationId: pending.scope.organizationId,
				workspaceId: pending.targetWorkspaceId,
			};
			const destination = durableObjectStubByName(
				host.env.WORKSPACE,
				host.env,
				tenantStoreName(target),
			) as unknown as WorkspaceRpc;
			const transfer = {
				transferId: pending.transferId,
				outputId,
				sourceWorkspaceId: pending.scope.workspaceId,
				targetWorkspaceId: pending.targetWorkspaceId,
			};
			const payload = await prepareDocumentTransfer(pending.scope, transfer);
			if (!payload.completed) {
				await destination.importDocumentTransfer(target, payload);
				const snapshot = payload.snapshot;
				for (const revision of snapshot.revisions)
					await publishOutputProjection(
						coreQueryDb(host.env),
						snapshot.output,
						revision,
						{
							historical: revision.id !== snapshot.output.currentRevisionId,
							continuesBurst: continuesOutputAutosaveBurst(
								snapshot.revisions.find(
									(row) => row.revision === revision.revision - 1,
								),
								revision,
							),
						},
					);
				const confirmed = await destination.confirmDocumentTransfer(
					target,
					transfer,
				);
				if (JSON.stringify(confirmed) !== JSON.stringify(payload.snapshot))
					throw new Error("Document transfer confirmation mismatch");
				await repointDocumentTransferIndex(
					coreQueryDb(host.env),
					pending.scope.organizationId,
					payload,
				);
			}
			await removeDocumentTransfer(pending.scope, transfer);
			const transfers = outputTransfers();
			delete transfers[outputId];
			host.store.put("output-transfers", transfers);
			return payload.snapshot.output;
		});
	}

	function completeOutputTransfer(
		scope: WorkspaceScope,
		outputId: string,
		transferId: string,
	) {
		host.bindScope(scope);
		if (host.store.get(`incoming-output:${outputId}`) === transferId)
			host.store.delete(`incoming-output:${outputId}`);
	}
	return {
		outputTransfers,
		prepareDocumentTransfer,
		importDocumentTransfer,
		confirmDocumentTransfer,
		removeDocumentTransfer,
		transferOutput,
		runOutputTransfer,
		completeOutputTransfer,
	};
}
