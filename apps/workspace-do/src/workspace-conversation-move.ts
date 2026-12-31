import type { DecisionNote } from "./workspace-message-queue";
import type { createWorkspacePersonChats } from "./workspace-person-chats";
import type { WorkspaceRpc } from "./workspace-rpc";
import {
	conversationTransferPage,
	conversationTransferTables,
	copyConversationUploads,
	insertTransferredConversationRows,
	type ConversationAddress,
	type ConversationMetadata,
	type ConversationMoveResult,
	type ConversationTransfer,
	type ConversationTransferRow,
	type ConversationTransferTable,
} from "./conversation-transfer";
import { withWorkspaceCoreStore } from "./core-store";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import { listOutputIdsCreatedByWorkspaceConversation } from "@tedix/db/queries/durable-sqlite/os-outputs";
import { tenantStoreName } from "@tedix/db/tenant-store/router";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { conversationParticipants } from "./person-chats";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { WorkspaceStorage } from "./runtime";
import type { WireEvent } from "./wire-events";
import { privateMemoryReader } from "./workspace-private-memory";
import { chatAwaitsTediApproval } from "./workspace-tedi-approval-answers";

interface Host {
	bindScope(scope: WorkspaceScope): void;
	readonly store: WorkspaceStorage;
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly running: Pick<Map<string, AbortController>, "has">;
	readonly deciding: Pick<Map<string, Promise<void>>, "has">;
	readonly db: TenantStoreDb;
	diagnostics(): Partial<WorkspaceLogFields>;
	readonly personChats: Pick<
		ReturnType<typeof createWorkspacePersonChats>,
		"markPersonChats" | "flushPersonChatsSoon" | "keepMovedChatGrouped"
	>;
	readonly events: SqlEventLedger;
	transferOutput: WorkspaceRpc["transferOutput"];
	removeConversation(
		conversationId: string,
		options: { redirect: ConversationAddress },
	): void;
	announceConversation(event: WireEvent): void;
	conversationTediId(conversationId: string): string | null;
	/** A tedi still works on a part this chat handed out, and answers here. */
	hasWorkingPart(conversationId: string): boolean;
}

export function createWorkspaceConversationMove(host: Host) {
	const conversationMoves = new Map<string, Promise<ConversationMoveResult>>();

	function conversationRedirect(
		scope: WorkspaceScope,
		id: string,
	): ConversationAddress | null {
		host.bindScope(scope);
		return (
			host.store.get<ConversationAddress>(`conversation-redirect:${id}`) ?? null
		);
	}

	function moveConversation(
		scope: WorkspaceScope,
		id: string,
		targetWorkspaceId: string,
	): Promise<ConversationMoveResult> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const redirect = conversationRedirect(scope, id);
			if (redirect)
				return redirect.workspaceId === targetWorkspaceId
					? { ok: true, destination: redirect }
					: { ok: false, reason: "different_destination" };
			const [metadata] = host.store.exec<ConversationMetadata>(
				"SELECT title, created_at, updated_at, last_turn_at, archived_at, pinned_at, without_memory FROM conversations WHERE id = ?",
				id,
			);
			if (!metadata) return { ok: false, reason: "missing" };
			if (targetWorkspaceId === scope.workspaceId)
				return {
					ok: true,
					destination: { workspaceId: scope.workspaceId, conversationId: id },
				};
			// Moving copies messages and derived summaries. Keep this chat in
			// the workspace where its protected reader was established.
			if (privateMemoryReader(host.store, id))
				return { ok: false, reason: "private_memory" };
			const key = `conversation-transfer:${id}`;
			let pending = host.store.get<{
				transfer: ConversationTransfer;
				outputIds: string[];
			}>(key);
			if (
				pending &&
				pending.transfer.destination.workspaceId !== targetWorkspaceId
			)
				return { ok: false, reason: "different_destination" };
			const running = conversationMoves.get(id);
			if (running) return running;
			if (!pending) {
				if (
					host.store.exec(
						"SELECT 1 FROM turns WHERE conversation_id = ? AND status IN ('running', 'waiting') UNION ALL SELECT 1 FROM approvals WHERE conversation_id = ? AND status = 'pending' UNION ALL SELECT 1 FROM queued_messages WHERE conversation_id = ? AND status IN ('queued', 'next', 'editing') LIMIT 1",
						id,
						id,
						id,
					).length ||
					host.hasWorkingPart(id) ||
					chatAwaitsTediApproval(host.ctx, id) ||
					host.store.get<DecisionNote[]>(`decision-notes:${id}`)?.length ||
					host.store
						.exec<{ turn_id: string }>(
							"SELECT turn_id FROM turns WHERE conversation_id = ?",
							id,
						)
						.some(({ turn_id }) => host.running.has(turn_id)) ||
					host.store
						.exec<{ approval_id: string }>(
							"SELECT approval_id FROM approvals WHERE conversation_id = ?",
							id,
						)
						.some(({ approval_id }) => host.deciding.has(approval_id))
				)
					return { ok: false, reason: "busy" };
				const outputIds = listOutputIdsCreatedByWorkspaceConversation(
					host.db,
					scope,
					id,
				);
				pending = {
					transfer: {
						source: { workspaceId: scope.workspaceId, conversationId: id },
						destination: {
							workspaceId: targetWorkspaceId,
							conversationId: crypto.randomUUID(),
						},
					},
					outputIds,
				};
				host.store.put("conversation-transfers", [
					...(host.store.get<string[]>("conversation-transfers") ?? []),
					id,
				]);
				host.store.put(key, pending);
			}
			const move = finishConversationMove(scope, pending, metadata)
				.catch((error): ConversationMoveResult => {
					workspaceLog.warn("Workspace chat move interrupted", {
						event: "workspace.conversation_move_interrupted",
						error,
						...host.diagnostics(),
					});
					return { ok: false, reason: "interrupted" };
				})
				.finally(() => conversationMoves.delete(id));
			conversationMoves.set(id, move);
			return move;
		});
	}

	async function finishConversationMove(
		scope: WorkspaceScope,
		{
			transfer,
			outputIds,
		}: { transfer: ConversationTransfer; outputIds: string[] },
		metadata: ConversationMetadata,
	): Promise<ConversationMoveResult> {
		const id = transfer.source.conversationId;
		const target = {
			organizationId: scope.organizationId,
			workspaceId: transfer.destination.workspaceId,
		};
		const destination = durableObjectStubByName(
			host.env.WORKSPACE,
			host.env,
			tenantStoreName(target),
		) as unknown as WorkspaceRpc;
		for (const outputId of outputIds) {
			const result = await host.transferOutput(
				scope,
				outputId,
				target.workspaceId,
			);
			if (!result.ok && result.reason !== "not_found")
				throw new Error("A file transfer is still in progress");
		}
		for (const table of conversationTransferTables) {
			let after = await destination.conversationImportCursor(
				target,
				transfer,
				table,
			);
			for (;;) {
				const rows = conversationTransferPage(host.store, table, id, after);
				if (!rows.length) break;
				if (table === "events")
					await copyConversationUploads(
						host.env.SKILL_ARTIFACTS,
						scope,
						target,
						rows,
					);
				after = await destination.importConversationPage(
					target,
					transfer,
					table,
					after,
					rows,
				);
			}
		}
		await destination.finishConversationImport(
			target,
			transfer,
			metadata,
			host.store.get<string>(`compaction:${id}`),
		);
		await host.personChats.keepMovedChatGrouped(
			scope,
			id,
			transfer.destination,
		);
		host.removeConversation(id, { redirect: transfer.destination });
		return { ok: true, destination: transfer.destination };
	}

	function conversationImportKey(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
	) {
		host.bindScope(scope);
		if (
			scope.workspaceId !== transfer.destination.workspaceId ||
			scope.workspaceId === transfer.source.workspaceId
		)
			throw new Error("Invalid conversation transfer scope");
		return `conversation-import:${transfer.destination.conversationId}`;
	}

	function conversationImportCursor(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		table: ConversationTransferTable,
	): number {
		const key = conversationImportKey(scope, transfer);
		return host.store.get<number>(`${key}:${table}`) ?? 0;
	}

	function importConversationPage(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		table: ConversationTransferTable,
		after: number,
		rows: ConversationTransferRow[],
	): number {
		const key = conversationImportKey(scope, transfer);
		return host.ctx.storage.transactionSync(() => {
			const cursor = conversationImportCursor(scope, transfer, table);
			if (cursor !== after) return cursor;
			insertTransferredConversationRows(
				host.store,
				table,
				transfer.destination.conversationId,
				rows,
			);
			const next = rows.at(-1)!.row_cursor;
			host.store.put(`${key}:${table}`, next);
			return next;
		});
	}

	function finishConversationImport(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		metadata: ConversationMetadata,
		compaction?: string,
	): void {
		const key = conversationImportKey(scope, transfer);
		if (host.store.get(key)) return;
		const id = transfer.destination.conversationId;
		host.ctx.storage.transactionSync(() => {
			host.store.run(
				"INSERT INTO conversations (id, title, created_at, updated_at, last_turn_at, archived_at, pinned_at, without_memory) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				id,
				metadata.title,
				metadata.created_at,
				metadata.updated_at,
				metadata.last_turn_at,
				metadata.archived_at,
				metadata.pinned_at ?? null,
				metadata.without_memory ?? null,
			);
			if (compaction) host.store.put(`compaction:${id}`, compaction);
			host.store.put(key, true);
		});
		host.personChats.markPersonChats(conversationParticipants(host.store, id));
		host.personChats.flushPersonChatsSoon();
		host.announceConversation(
			host.events.append(id, {
				type: "conversation.updated",
				conversationId: id,
				title: metadata.title ?? undefined,
				archivedAt: metadata.archived_at,
				pinnedAt: metadata.pinned_at ?? null,
				tediId: host.conversationTediId(id),
				...(metadata.without_memory ? { withoutMemory: true as const } : {}),
			}),
		);
	}
	return {
		conversationRedirect,
		moveConversation,
		conversationImportCursor,
		importConversationPage,
		finishConversationImport,
	};
}
