import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	StartWorkspaceRunSchema,
	type StartWorkspaceRun,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import type { StartedAgentRun } from "@tedix/api-contract/schemas/agent-run-report";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { z } from "zod";
import { withWorkspaceCoreStore } from "./core-store";
import { workspaceSessionAccess } from "./session-access";
import { unsavableTextError } from "./call-failure";
import { startRun } from "./data-port-runs";
import { workspaceMachine, type MachineService } from "./machine";
import { workspaceLog } from "./log";
import type { TurnRequest, WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceDataPort } from "./data-port";
import type { TurnRow } from "./workspace-chat-rows";
import {
	rememberApprovalMode,
	type createWorkspaceTurnPolicy,
} from "./workspace-turn-policy";
import type { createWorkspaceConversations } from "./workspace-conversations";
import type { createWorkspaceConversationWork } from "./workspace-conversation-work";

export function createWorkspaceExplicitTask(host: {
	env: WorkspaceEnv;
	ctx: DurableObjectState;
	bindScope(scope: WorkspaceScope): void;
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
	/** The turn this request already wrote; another message's id is refused. */
	function startedTurn(
		turnId: string,
		conversationId: string,
		actorId: string,
	) {
		const turn = host.turn(turnId);
		if (!turn) return undefined;
		const [started] = host.events.ofTurn(turnId, "turn.started");
		if (
			turn.actor_id !== actorId ||
			turn.actor_kind !== "user" ||
			turn.conversation_id !== conversationId ||
			started?.type !== "turn.started" ||
			!started.backgroundTask
		)
			throw new Error("This request ID belongs to another message");
		return { seq: turn.first_seq ?? host.events.latestSeq() };
	}

	/** Shows a started run as a finished turn and links its Work to the chat. */
	async function writeStartedRun(
		scope: WorkspaceScope,
		input: {
			turnId: string;
			conversationId: string;
			newChat: boolean;
			initialApprovalMode?: ApprovalMode;
			withoutMemory?: true;
			actorId: string;
			title: string;
			text: string;
			run: { workItemId: string } & Record<string, unknown>;
		},
	) {
		const { turnId, conversationId, actorId } = input;
		const written = host.ctx.storage.transactionSync(() => {
			const prior = startedTurn(turnId, conversationId, actorId);
			if (prior) return { ...prior, created: false };
			const now = new Date().toISOString();
			if (input.newChat)
				host.conversations.ensureConversation(
					null,
					input.title,
					now,
					null,
					conversationId,
					undefined,
					input.withoutMemory,
				);
			else
				host.conversations.ensureConversation(conversationId, input.title, now);
			if (input.newChat && input.initialApprovalMode)
				rememberApprovalMode(
					host.store,
					conversationId,
					actorId,
					input.initialApprovalMode,
				);
			host.store.put("activity-scope", scope);
			const started = host.events.append(conversationId, {
				type: "turn.started",
				turnId,
				text: input.text,
				authorId: actorId,
				authorKind: "person",
				backgroundTask: true,
			});
			host.store.run(
				"INSERT INTO turns (turn_id, conversation_id, started_at, finished_at, status, actor_id, actor_kind, first_seq) VALUES (?, ?, ?, ?, 'finished', ?, 'user', ?)",
				turnId,
				conversationId,
				now,
				now,
				actorId,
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
				result: JSON.stringify(input.run),
			});
			host.events.append(conversationId, {
				type: "turn.finished",
				turnId,
				status: "done",
				durationMs: 0,
			});
			return { seq: started.seq, created: true };
		});
		await host
			.link(scope, { turnId, conversationId }, input.run.workItemId)
			.catch((error: unknown) =>
				workspaceLog.warn("Background task started but its chat link failed", {
					event: "workspace.work_link_failed",
					error,
				}),
			);
		return written;
	}

	/** Opens a chat for a run the API started; a repeat finds the same chat. */
	function openStartedRun(scope: WorkspaceScope, started: StartedAgentRun) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const { actorId, title, text } = started;
			const chatId = z.uuid().parse(started.chatId);
			const access = await workspaceSessionAccess(
				host.env,
				{ scope, actorId, actorKind: "user", scopes: null },
				true,
			);
			if (access !== "allowed")
				throw new Error("This person cannot chat in this workspace");
			const textError = unsavableTextError([title, text]);
			if (textError) throw new Error(textError);
			await writeStartedRun(scope, {
				turnId: chatId,
				conversationId: chatId,
				newChat: true,
				actorId,
				title,
				text,
				run: {
					kind: "agent_run",
					workItemId: started.workItemId,
					title,
					executor: "tedi",
					url: `/work/items/${started.workItemId}`,
					requestedAt: started.requestedAt,
				},
			});
			return { conversationId: chatId };
		});
	}

	async function dispatchTask(
		scope: WorkspaceScope,
		input: TurnRequest,
		id: string,
		task: StartWorkspaceRun,
	) {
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

		const existing = startedTurn(turnId, conversationId, input.actorId);
		if (existing) return { turnId, conversationId, seq: existing.seq };
		if (input.conversationId)
			host.conversations.conversationRow(conversationId);
		const initialApprovalMode =
			!input.conversationId && input.memberChat
				? input.initialApprovalMode
				: undefined;
		const policy = await host.policy(
			scope,
			input.actorId,
			conversationId,
			input.memberChat === true,
			initialApprovalMode,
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

		const written = await writeStartedRun(scope, {
			turnId,
			conversationId,
			newChat: !input.conversationId,
			withoutMemory: input.withoutMemory,
			initialApprovalMode,
			actorId: input.actorId,
			title: draft.title,
			text: draft.brief,
			run,
		});
		const receipt = { turnId, conversationId, seq: written.seq };
		if (!written.created) return receipt;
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
	}

	return { dispatchTask, openStartedRun };
}
