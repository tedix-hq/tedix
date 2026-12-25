import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	StartWorkspaceRunSchema,
	type StartWorkspaceRun,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { z } from "zod";
import { unsavableTextError } from "./call-failure";
import { startRun } from "./data-port-runs";
import { workspaceMachine, type MachineService } from "./machine";
import { workspaceLog } from "./log";
import type { TurnRequest, WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceDataPort } from "./data-port";
import type { TurnRow } from "./workspace-chat-rows";
import type { createWorkspaceTurnPolicy } from "./workspace-turn-policy";
import type { createWorkspaceConversations } from "./workspace-conversations";
import type { createWorkspaceConversationWork } from "./workspace-conversation-work";

export function createWorkspaceExplicitTask(host: {
	env: WorkspaceEnv;
	ctx: DurableObjectState;
	store: WorkspaceStorage;
	events: SqlEventLedger;
	conversations: ReturnType<typeof createWorkspaceConversations>;
	turn: (id: string) => TurnRow | undefined;
	workspace: (
		scope: WorkspaceScope,
	) => ReturnType<WorkspaceDataPort["workspace"]>;
	policy: ReturnType<typeof createWorkspaceTurnPolicy>["explicitRunPolicy"];
	link: ReturnType<
		typeof createWorkspaceConversationWork
	>["linkConversationWork"];
	machineService: () => MachineService;
}) {
	return async (
		scope: WorkspaceScope,
		input: TurnRequest,
		id: string,
		task: StartWorkspaceRun,
	) => {
		if (
			input.actorKind !== "user" ||
			input.fromAppId ||
			input.runReport ||
			input.scheduledTask
		)
			throw new Error(
				"Only a person's own message can start a background task",
			);
		const turnId = z.uuid().parse(id);
		const conversationId = input.conversationId ?? turnId;
		const draft = StartWorkspaceRunSchema.parse(task);
		const textError = unsavableTextError([draft]);
		if (textError) throw new Error(textError);

		const existing = host.turn(turnId);
		if (existing) {
			const [started] = host.events.ofTurn(turnId, "turn.started");
			if (
				existing.actor_id !== input.actorId ||
				existing.actor_kind !== "user" ||
				existing.conversation_id !== conversationId ||
				started?.type !== "turn.started" ||
				!started.backgroundTask
			)
				throw new Error("This request ID belongs to another message");
			return {
				turnId,
				conversationId,
				seq: existing.first_seq ?? host.events.latestSeq(),
			};
		}
		if (input.conversationId)
			host.conversations.conversationRow(conversationId);
		const policy = await host.policy(
			scope,
			input.actorId,
			conversationId,
			input.memberChat === true,
		);
		if (policy.mode === "read_only")
			throw new Error("This chat is in Read only mode");
		const { projectId, ...run } = await startRun(
			{
				scope,
				deps: {
					...scope,
					core: coreQueryDb(host.env),
					actingUserId: input.actorId,
					agentTurnId: turnId,
					conversationId,
					personScope: policy.privateChat,
					answeringTediId: null,
					approvalMode: policy.mode,
				},
				workspace: () => host.workspace(scope),
			},
			draft,
			true,
		);

		const written = host.ctx.storage.transactionSync(() => {
			const prior = host.turn(turnId);
			if (prior) {
				const [started] = host.events.ofTurn(turnId, "turn.started");
				if (
					prior.actor_id !== input.actorId ||
					prior.conversation_id !== conversationId ||
					started?.type !== "turn.started" ||
					!started.backgroundTask
				)
					throw new Error("This request ID belongs to another message");
				return {
					seq: prior.first_seq ?? host.events.latestSeq(),
					created: false,
				};
			}
			const now = new Date().toISOString();
			if (!input.conversationId)
				host.conversations.ensureConversation(
					null,
					draft.title,
					now,
					null,
					conversationId,
				);
			else
				host.conversations.ensureConversation(conversationId, draft.title, now);
			host.store.put("activity-scope", scope);
			const started = host.events.append(conversationId, {
				type: "turn.started",
				turnId,
				text: draft.brief,
				authorId: input.actorId,
				authorKind: "person",
				backgroundTask: true,
			});
			host.store.run(
				"INSERT INTO turns (turn_id, conversation_id, started_at, finished_at, status, actor_id, actor_kind, first_seq) VALUES (?, ?, ?, ?, 'finished', ?, 'user', ?)",
				turnId,
				conversationId,
				now,
				now,
				input.actorId,
				started.seq,
			);
			host.events.append(conversationId, {
				type: "step.finished",
				turnId,
				stepId: turnId,
				tool: "work.startRun",
				summary: "Background task started",
				status: "ok",
				durationMs: 0,
				result: JSON.stringify(run),
			});
			host.events.append(conversationId, {
				type: "turn.finished",
				turnId,
				status: "done",
				durationMs: 0,
			});
			return { seq: started.seq, created: true };
		});
		const receipt = { turnId, conversationId, seq: written.seq };
		if (!written.created) return receipt;
		await host
			.link(scope, { turnId, conversationId }, run.workItemId)
			.catch((error: unknown) =>
				workspaceLog.warn("Background task started but its chat link failed", {
					event: "workspace.work_link_failed",
					error,
				}),
			);
		if (policy.machineAccess)
			host.ctx.waitUntil(
				workspaceMachine({
					scope,
					conversationId,
					userId: input.actorId,
					api: host.machineService(),
				}).wakeRunner(
					{
						workItemId: run.workItemId,
						projectId,
						executor: run.executor,
					},
					!!draft.shipAndVerify,
				),
			);
		return receipt;
	};
}
