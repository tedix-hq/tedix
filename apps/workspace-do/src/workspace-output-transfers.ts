import { continuesOutputAutosaveBurst } from "@tedix/api-contract/utils/os-output-autosave";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	executeOutputQuery,
	type OutputQueryResult,
	type OutputTransferResult,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import { announceOsWorkspaceChange } from "@tedix/db/queries/os-workspace-events";
import { repointDocumentTransferIndex } from "@tedix/db/queries/workspace-feed/document-transfer";
import { publishOutputProjection } from "@tedix/db/queries/workspace-feed/output-publication";
import { tenantStoreName } from "@tedix/db/tenant-store/router";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceScope } from "./env";
import { createWorkspaceDocumentTransfers } from "./workspace-document-transfers";
import {
	documentTransferOwnerKey,
	incomingOutputKey,
	type PendingOutputTransfer,
	readPendingOutputTransfers,
	writePendingOutputTransfers,
} from "./workspace-output-transfer-state";
import type { WorkspaceRpc } from "./workspace-rpc";

type Host = Parameters<typeof createWorkspaceDocumentTransfers>[0] & {
	scheduleAlarm(due: number): Promise<void>;
	readonly keepaliveMs: number;
	published(): Promise<void>;
};

export function createWorkspaceOutputTransfers(host: Host) {
	const documentTransfers = createWorkspaceDocumentTransfers(host);
	const inflightTransfers = new Map<
		string,
		Promise<NonNullable<OutputQueryResult<"get">>>
	>();

	function outputTransfers() {
		return readPendingOutputTransfers(host.store);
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
					documentTransferOwnerKey(outputId),
				);
				if (
					(pending && pending.targetWorkspaceId !== targetWorkspaceId) ||
					(owner && owner !== pending?.transferId) ||
					host.store.get(incomingOutputKey(outputId))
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
					writePendingOutputTransfers(host.store, {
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
			const payload = await documentTransfers.prepareDocumentTransfer(
				pending.scope,
				transfer,
			);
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
							transferred: true,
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
			await documentTransfers.removeDocumentTransfer(pending.scope, transfer);
			// The destination's file list heard of it through its feed entry.
			await announceOsWorkspaceChange(
				coreQueryDb(host.env),
				pending.scope.workspaceId,
				"files",
			);
			const transfers = outputTransfers();
			delete transfers[outputId];
			writePendingOutputTransfers(host.store, transfers);
			return payload.snapshot.output;
		});
	}

	return {
		...documentTransfers,
		outputTransfers,
		transferOutput,
		runOutputTransfer,
	};
}
