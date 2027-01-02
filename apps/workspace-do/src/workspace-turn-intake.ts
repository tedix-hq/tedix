import { OsTimeZoneSchema } from "@tedix/api-contract/schemas/user-settings";
import { personTimeZoneKey } from "./chat-schedules";
import type { WorkspaceChatModelChoice } from "@tedix/api-contract/schemas/model-catalog";
import type { ChatScheduleCostRoute } from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	ownModelGoneText,
	runsOnOwnAi,
} from "@tedix/api-contract/schemas/model-fallback";
import {
	isOwnComputerModelId,
	isOwnPlanModelId,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import {
	parseWorkspaceChatCommand,
	WORKSPACE_GOAL_MAX_CHARS,
} from "@tedix/api-contract/schemas/workspace-chat-commands";
import { WorkspaceChatFocusSchema } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { OwnPlanMiss } from "@tedix/api-contract/schemas/workspace-files";
import type { StartWorkspaceRun } from "@tedix/api-contract/schemas/workspace-work-chat";
import {
	OWN_PLAN_FILE_TYPES,
	resolveAttachments,
	workspaceImageAttachment,
	workspaceChatUpload,
	type WorkspaceImageAttachment,
} from "./attachments";
import { withWorkspaceCoreStore } from "./core-store";
import type {
	ActorKind,
	TurnRequest,
	WorkspaceEnv,
	WorkspaceScope,
} from "./env";
import type { SqlEventLedger } from "./event-ledger";
import {
	defaultWorkspaceModelId,
	usesMemberRunnerForWorkspaceTurn,
} from "./model-catalog";
import { localWorkspaceModel } from "./model";
import type { WorkspaceStorage } from "./runtime";
import type { TurnRow } from "./workspace-chat-rows";
import type { createWorkspaceChatSchedules } from "./workspace-chat-schedules";
import type { createWorkspaceConversations } from "./workspace-conversations";
import type { WorkspaceGoals } from "./workspace-goal";
import {
	type QueuedRequest,
	createWorkspaceMessageQueue,
	queuedReceipt,
} from "./workspace-message-queue";
import { PI_WAKE_RETRY_MS } from "./workspace-pi-alarm";
import type { createWorkspacePlan } from "./workspace-plan";
import { appFocusPrompt, isAgentBrowserTurn } from "./workspace-turn-input";
import type { createWorkspaceTurnModels } from "./workspace-turn-models";
import {
	rememberApprovalMode,
	type createWorkspaceTurnPolicy,
} from "./workspace-turn-policy";
import { OwnModelGoneError } from "./own-model-gone";
import { newPartResults } from "./workspace-chat-parts";
import {
	canReadPrivateMemoryChat,
	PRIVATE_MEMORY_CHAT,
	privateMemoryReader,
} from "./workspace-private-memory";
import {
	assertWorkspaceGuestTedi,
	workspaceSessionAccess,
	WorkspaceGuestTediDeniedError,
} from "./session-access";

const automaticReport = (input: TurnRequest) =>
	Boolean(input.runReport || input.commandReport);

interface Host {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly events: Pick<
		SqlEventLedger,
		"latestSeq" | "hasChatFile" | "ofTurn" | "append"
	>;
	readonly queue: Pick<
		ReturnType<typeof createWorkspaceMessageQueue>,
		"queuedMessage" | "queueMessage" | "takeDecisionNotes"
	>;
	readonly chatSchedules: Pick<
		ReturnType<typeof createWorkspaceChatSchedules>,
		"assertChatTaskPending"
	>;
	readonly conversations: Pick<
		ReturnType<typeof createWorkspaceConversations>,
		| "assertConversationWritable"
		| "conversationModel"
		| "conversationTediId"
		| "ensureConversation"
		| "hasConversation"
	>;
	readonly running: Map<string, AbortController>;
	readonly goals: Pick<WorkspaceGoals, "read" | "set" | "end">;
	cancelTurn(scope: WorkspaceScope, turnId: string): Promise<boolean>;
	bindScope(scope: WorkspaceScope): void;
	dispatchTask(
		scope: WorkspaceScope,
		input: TurnRequest,
		turnId: string,
		task: StartWorkspaceRun,
	): Promise<{ turnId: string; conversationId: string; seq: number }>;
	turn(turnId: string): TurnRow | undefined;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	defaultAnswerer: ReturnType<
		typeof createWorkspaceTurnPolicy
	>["defaultAnswerer"];
	privateTo: ReturnType<typeof createWorkspaceTurnPolicy>["privateTo"];
	refreshModelCatalog(organizationId: string): Promise<void>;
	configuredModels: ReturnType<
		typeof createWorkspaceTurnModels
	>["configuredModels"];
	personChatModelRef(): string | undefined;
	ownChatDefaultRef(): string | null;
	creditsOff(organizationId: string): Promise<boolean>;
	localChatModels: ReturnType<
		typeof createWorkspaceTurnModels
	>["localChatModels"];
	dataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
	): Parameters<typeof resolveAttachments>[0];
	continuationPrompt: ReturnType<
		typeof createWorkspacePlan
	>["continuationPrompt"];
	scheduleAlarm(due: number): Promise<void>;
	execute(
		scope: WorkspaceScope,
		turnId: string,
		conversationId: string,
		input: TurnRequest & { imageAttachments?: WorkspaceImageAttachment[] },
		controller: AbortController,
		explicitModelPick: boolean,
	): Promise<void>;
}

export function createWorkspaceTurnIntake(host: Host) {
	function inheritedProviderModel(conversationId: string) {
		const kept = host.conversations.conversationModel(conversationId);
		if (
			kept &&
			!isOwnComputerModelId(kept.modelId) &&
			(kept.ownModel || runsOnOwnAi(kept.modelId))
		)
			return kept;
	}

	function ownDefaultModel() {
		const modelId = host.ownChatDefaultRef()?.replace(/^workers-ai\//, "");
		return modelId ? { modelId, ownModel: true as const } : undefined;
	}

	async function previewChatScheduleCost(
		scope: WorkspaceScope,
		userId: string,
		conversationId: string,
	): Promise<ChatScheduleCostRoute | null> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const session = {
				scope,
				actorId: userId,
				actorKind: "user" as const,
				scopes: null,
			};
			const access = await workspaceSessionAccess(host.env, session, true);
			if (access === "unknown") return "unknown";
			if (
				access !== "allowed" ||
				!host.conversations.hasConversation(scope, conversationId) ||
				!canReadPrivateMemoryChat(host.store, conversationId, userId)
			)
				return null;
			const tediId = host.conversations.conversationTediId(conversationId);
			try {
				await assertWorkspaceGuestTedi(host.env, session, tediId ?? undefined);
			} catch (error) {
				if (error instanceof WorkspaceGuestTediDeniedError) return null;
				throw error;
			}
			if (privateMemoryReader(host.store, conversationId))
				return "private_memory";
			await host.refreshModelCatalog(scope.organizationId);
			const models = host.configuredModels();
			const own = inheritedProviderModel(conversationId) ?? ownDefaultModel();
			const modelId =
				own?.modelId ??
				defaultWorkspaceModelId(
					models,
					tediId ? host.personChatModelRef() : undefined,
				);
			if (!modelId) return "model_unavailable";
			const model = models.find(({ id }) => id === modelId);
			if (own && !(model && runsOnOwnAi(model.id, model)))
				return "own_model_unavailable";
			// Scheduled turns have no sender for the personal-runner fallback.
			if (
				isOwnComputerModelId(modelId) ||
				(!own &&
					usesMemberRunnerForWorkspaceTurn(
						await host.creditsOff(scope.organizationId),
						false,
					))
			)
				return "credits_disabled";
			if (localWorkspaceModel(host.env, modelId)) return "local_model";
			if (own || model?.payer === "tenant") return "organization_provider";
			if (
				modelId.startsWith("@cf/") &&
				host.env.ENVIRONMENT === "development" &&
				host.env.TEDIX_LOCAL_WORKERS_AI_ROUTE
			)
				return "local_workers_ai";
			return model?.payer === "tedix" ? "tedix_credits" : "unknown";
		});
	}

	async function sendTurn(
		scope: WorkspaceScope,
		input: TurnRequest,
		displayText?: string,
	): Promise<{
		turnId: string;
		conversationId: string;
		seq: number;
		queued?: true;
	}> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			if (
				input.newConversationId &&
				host.conversations.hasConversation(scope, input.newConversationId)
			)
				input = {
					...input,
					conversationId: input.newConversationId,
					initialApprovalMode: undefined,
					withoutMemory: undefined,
				};
			if (
				!canReadPrivateMemoryChat(
					host.store,
					input.conversationId,
					input.actorKind === "user" ? input.actorId : undefined,
				)
			)
				throw new Error(PRIVATE_MEMORY_CHAT);
			const turnId = input.turnId ?? crypto.randomUUID();
			if (input.backgroundTask !== undefined)
				return host.dispatchTask(scope, input, turnId, input.backgroundTask);
			const existing = host.turn(turnId);
			if (existing) {
				return {
					turnId,
					conversationId: existing.conversation_id,
					seq: existing.first_seq ?? host.events.latestSeq(),
				};
			}
			const waiting = host.queue.queuedMessage(turnId);
			if (waiting) return queuedReceipt(waiting);
			// Resolved again when a queued message starts: the setting or the
			// sender's right to the tedi may have changed meanwhile.
			let answererNote: string | undefined;
			// Both read the database and neither needs the other's answer.
			const [resolved] = await Promise.all([
				input.defaultTedi ? host.defaultAnswerer(scope, input.actorId) : null,
				input.denialAcknowledgment
					? null
					: host.refreshModelCatalog(scope.organizationId),
			]);
			if (input.defaultTedi) {
				if (resolved && "note" in resolved) answererNote = resolved.note;
				input = {
					...input,
					tediId:
						resolved && "tediId" in resolved ? resolved.tediId : undefined,
				};
			}
			let modelId: string | undefined;
			if (!input.denialAcknowledgment) {
				const models = host.configuredModels();
				const localModels = async () =>
					input.actorKind === "user" &&
					!input.fromAppId &&
					!input.resumeWorkItemId
						? host.localChatModels(scope, input.actorId)
						: [];
				const isOffered = async (id: string) =>
					(isOwnComputerModelId(id) ? await localModels() : models).some(
						(model) => model.id === id,
					);
				const onOwnAi = (id: string) =>
					runsOnOwnAi(
						id,
						models.find((model) => model.id === id),
					);
				// A chat on someone's own AI never moves to Tedix credits by
				// itself: the person chooses what answers instead.
				const requireOwn = async (id: string) => {
					if (!onOwnAi(id) || !(await isOffered(id)))
						throw new OwnModelGoneError(id, [
							...models,
							...(await localModels()),
						]);
				};
				// A member's message that names no model, such as one sent before
				// the page knew the models, stays on the conversation's model.
				if (!input.modelId && input.memberChat && input.conversationId) {
					const kept = host.conversations.conversationModel(
						input.conversationId,
					);
					if (kept && (kept.ownModel || runsOnOwnAi(kept.modelId)))
						await requireOwn(kept.modelId);
					if (kept && (await isOffered(kept.modelId)))
						input = { ...input, ...kept };
				}
				// A task or report in the chat, or the reply after an approval, runs
				// on that chat's own key or gateway too. If it is gone, the turn says
				// so instead of using credits. A model on someone's computer answers
				// only what they send themselves.
				const saysItInTheChat =
					automaticReport(input) ||
					(!input.modelId &&
						!input.memberChat &&
						!input.scheduledTask?.schedule);
				if (!input.modelId && !input.memberChat && input.conversationId) {
					const kept = inheritedProviderModel(input.conversationId);
					if (kept) input = { ...input, ...kept };
				}
				// A person's chat with a tedi, or in their own private workspace,
				// uses the administrator's default for a person's chat, as do reports.
				const personChat =
					!input.modelId &&
					(Boolean(input.tediId || automaticReport(input)) ||
						(input.actorKind === "user" &&
							(await host.privateTo(scope, input.actorId))));
				const ownDefault =
					!input.modelId &&
					(personChat || input.memberChat || input.scheduledTask)
						? ownDefaultModel()
						: undefined;
				if (ownDefault) input = { ...input, ...ownDefault };
				// A message is refused before it starts, and a task's schedule pauses.
				// Any other turn starts and fails, so the chat shows why.
				if (
					input.modelId &&
					!saysItInTheChat &&
					(input.ownModel || (input.memberChat && runsOnOwnAi(input.modelId)))
				)
					await requireOwn(input.modelId);
				if (input.modelId && !saysItInTheChat)
					input = {
						...input,
						ownModel: onOwnAi(input.modelId) ? true : undefined,
					};
				modelId =
					input.modelId ??
					defaultWorkspaceModelId(
						models,
						personChat ? host.personChatModelRef() : undefined,
					);
				if (!modelId)
					throw Object.assign(
						new Error("No model is configured for workspace chat"),
						{ code: "model_unavailable" },
					);
				if (
					!input.scheduledTask &&
					!(saysItInTheChat && input.modelId) &&
					!(await isOffered(modelId))
				)
					throw Object.assign(
						new Error("This model is not configured for workspace chat"),
						{ code: "model_unavailable" },
					);
				if (
					input.reasoningEffort &&
					!models
						.find(({ id }) => id === modelId)
						?.reasoningEfforts?.includes(input.reasoningEffort)
				)
					throw new Error("This model does not support the selected effort.");
			}
			const text = input.text.trim();
			if (!text) throw new Error("A turn needs text");
			const focus =
				input.actorKind === "user" && !input.fromAppId
					? WorkspaceChatFocusSchema.safeParse(input.focus).data
					: undefined;
			input = { ...input, focus };
			const selected = await resolveAttachments(
				host.dataPort(scope, input.actorKind),
				input.attachments,
				(file, canReadChatUpload) =>
					workspaceImageAttachment(
						host.env.SKILL_ARTIFACTS,
						scope,
						file,
						canReadChatUpload,
						OWN_PLAN_FILE_TYPES["claude-code"],
					),
				async (resourceId) => {
					const upload = await workspaceChatUpload(
						host.env.SKILL_ARTIFACTS,
						scope,
						resourceId,
					);
					if (!upload) return null;
					if (
						(upload.createdByKind === input.actorKind &&
							upload.createdById === input.actorId) ||
						(input.conversationId &&
							host.events.hasChatFile(input.conversationId, resourceId))
					)
						return upload;
					return null;
				},
				isOwnPlanModelId(modelId) ? modelId : undefined,
			);
			// Resolving file bodies yields; a retried frame may have admitted this id.
			const admitted = host.turn(turnId);
			if (admitted)
				return {
					turnId,
					conversationId: admitted.conversation_id,
					seq: admitted.first_seq ?? host.events.latestSeq(),
				};
			const requeued = host.queue.queuedMessage(turnId);
			if (requeued) return queuedReceipt(requeued);
			const now = new Date().toISOString();
			host.store.put("activity-scope", scope);
			const author = {
				authorId: input.actorId,
				authorKind:
					input.actorKind === "tedi" ? ("tedi" as const) : ("person" as const),
				...(input.fromAppId ? { fromAppId: input.fromAppId } : {}),
			};
			// Controls are a signed-in person's own; anyone else's text stays text.
			const typed =
				input.actorKind === "user" &&
				!input.fromAppId &&
				!input.scheduledTask &&
				!input.handedFrom &&
				!input.runReport &&
				!input.commandReport &&
				!input.denialAcknowledgment &&
				!input.resumeWorkItemId
					? parseWorkspaceChatCommand(text)
					: null;
			// The composer runs `/side` and `/fork`; here they are ordinary text.
			const command =
				typed?.name === "side" || typed?.name === "fork" ? null : typed;
			const goalClear =
				command?.name === "goal" && command.argument === "clear";
			const criterion =
				command?.name === "goal" && !goalClear ? command.argument : "";
			if (criterion.length > WORKSPACE_GOAL_MAX_CHARS)
				throw new Error(
					`A goal can be at most ${WORKSPACE_GOAL_MAX_CHARS} characters.`,
				);
			input = {
				...input,
				control: criterion ? undefined : (command ?? undefined),
			};
			let working = input.conversationId
				? host.runningTurnIn(input.conversationId)
				: undefined;
			if (working && command) {
				// `/goal clear` stops the goal's own work at once.
				if (
					!goalClear ||
					!host.goals.end(input.conversationId!, working.turn_id, "cleared")
				)
					throw new Error(
						`Wait for the reply to finish, or press Stop, before /${command.name}.`,
					);
				await host.cancelTurn(scope, working.turn_id);
				working = host.runningTurnIn(input.conversationId!);
				if (working) throw new Error("The reply is still stopping. Try again.");
				input = { ...input, goalClearedAtIntake: true };
			}
			const retried = input.retryOfTurnId
				? host.events.ofTurn(input.retryOfTurnId, "turn.started")[0]
				: undefined;
			const continueOfTurnId =
				input.continueOfTurnId ??
				(retried?.type === "turn.started" &&
				retried.conversationId === input.conversationId &&
				retried.text === text
					? retried.continueOfTurnId
					: undefined);
			const continuation = continueOfTurnId
				? host.continuationPrompt(input.conversationId, continueOfTurnId)
				: null;
			if (working) {
				if (continuation || input.resumeWorkItemId)
					throw new Error("A reply is already in progress");
				// A run's report never joins a working turn, which may run code.
				if (
					input.runReport ||
					input.commandReport ||
					input.checkoutContinuation ||
					input.scheduledTask
				)
					throw new Error("A turn is already working in this conversation");
				const shown: QueuedRequest["shown"] = {
					text,
					...(displayText ? { displayText } : {}),
					...(focus ? { focus } : {}),
					...(selected.attachments.length
						? { attachments: selected.attachments }
						: {}),
					...(input.delivery ? { delivery: input.delivery } : {}),
					...author,
				};
				const request: QueuedRequest = {
					// Resolve the model again when this queued message starts. Keep
					// the resolved id separately so local-model messages still wait
					// for their own turn instead of joining another model's context.
					input: { ...input },
					selectedModelId: modelId,
					...(selected.images.length
						? { imageAttachments: selected.images }
						: {}),
					...(displayText ? { displayText } : {}),
					shown,
				};
				return queuedReceipt(
					host.queue.queueMessage(working, turnId, now, {
						actorId: input.actorId,
						actorKind: input.actorKind,
						modelText: text + selected.context + appFocusPrompt(focus),
						request,
					}),
				);
			}
			if (
				isAgentBrowserTurn(input.actorKind, input.actorId) &&
				host.store.get(`agent-browser-chat-deleted:${input.actorId}:${turnId}`)
			)
				throw new Error("This test chat was already deleted");
			if (input.scheduledTask?.schedule && input.conversationId)
				host.chatSchedules.assertChatTaskPending(
					input.conversationId,
					input.scheduledTask.schedule,
				);
			if (input.conversationId)
				host.conversations.assertConversationWritable(input.conversationId);
			if (
				(input.commandInvestigation ||
					input.readOnlyInvestigation ||
					input.checkoutContinuation ||
					input.resumeWorkItemId) &&
				(!input.conversationId ||
					!host.conversations.hasConversation(scope, input.conversationId))
			)
				throw new Error("The original conversation is no longer available.");
			const conversationId = host.conversations.ensureConversation(
				input.conversationId ?? null,
				text,
				now,
				input.tediId ?? (input.actorKind === "tedi" ? input.actorId : null),
				input.newConversationId,
				input.sideChatParentId,
				input.withoutMemory,
			);
			if (
				!input.conversationId &&
				input.memberChat &&
				input.initialApprovalMode
			)
				rememberApprovalMode(
					host.store,
					conversationId,
					input.actorId,
					input.initialApprovalMode,
				);
			const zone = OsTimeZoneSchema.safeParse(input.timeZone).data;
			if (zone && input.actorKind === "user")
				host.store.put(personTimeZoneKey(input.actorId), zone);
			host.store.run(
				"INSERT INTO turns (turn_id, conversation_id, started_at, status, actor_id, actor_kind, tedi_id) VALUES (?, ?, ?, 'running', ?, ?, ?)",
				turnId,
				conversationId,
				now,
				input.actorId,
				input.actorKind,
				input.tediId ?? null,
			);
			const startEvent = {
				type: "turn.started" as const,
				...(input.memberChat ? { memberChat: true as const } : {}),
				...(input.retryOfTurnId ? { retryOfTurnId: input.retryOfTurnId } : {}),
				...(continueOfTurnId ? { continueOfTurnId } : {}),
				...(input.resumeWorkItemId ? { resumedWork: true as const } : {}),
				...(input.resumeReadOfTurnId
					? { resumeReadOfTurnId: input.resumeReadOfTurnId }
					: {}),
				turnId,
				text,
				...(goalClear ? { goalClear: true as const } : {}),
				...(displayText ? { displayText } : {}),
				...(focus ? { focus } : {}),
				...(selected.attachments.length
					? { attachments: selected.attachments }
					: {}),
				...author,
				respondingTediId:
					input.tediId ?? (input.actorKind === "tedi" ? input.actorId : null),
				...(answererNote ? { answererNote } : {}),
				...(!input.conversationId && input.sideChatParentId
					? { sideChatParentId: input.sideChatParentId }
					: {}),
				...(input.handedFrom ? { handedFrom: input.handedFrom } : {}),
				...(input.scheduledTask
					? { scheduledFor: input.scheduledTask.personId }
					: {}),
				...(input.scheduledTask?.personCreated
					? { personCreatedSchedule: true as const }
					: {}),
				...(input.runReport ? { runReport: input.runReport } : {}),
				...(input.commandReport ? { commandReport: input.commandReport } : {}),
				...(input.checkoutContinuation
					? { checkoutContinuation: true as const }
					: {}),
				...(input.modelId ? { requestedModelId: input.modelId } : {}),
				...(input.modelId && input.ownModel ? { ownModel: true as const } : {}),
				...(input.reasoningEffort
					? { reasoningEffort: input.reasoningEffort }
					: {}),
			};
			const started = host.events.append(conversationId, startEvent);
			host.store.run(
				"UPDATE turns SET first_seq = ? WHERE turn_id = ?",
				started.seq,
				turnId,
			);
			if (criterion)
				host.goals.set(conversationId, turnId, {
					criterion,
					actorId: input.actorId,
					...(input.tediId ? { tediId: input.tediId } : {}),
					...(input.memberChat ? { memberChat: true as const } : {}),
				});
			// Decisions made while an earlier turn worked reach the model with
			// this message; the chat shows only what the person wrote.
			const decisions =
				input.control ||
				input.commandInvestigation ||
				input.readOnlyInvestigation ||
				input.denialAcknowledgment
					? ""
					: host.queue
							.takeDecisionNotes(conversationId)
							.map((note) => `${note.text}\n\n`)
							.join("") + newPartResults(host.store, conversationId, turnId);
			const controller = new AbortController();
			host.running.set(turnId, controller);
			await host.scheduleAlarm(Date.now() + PI_WAKE_RETRY_MS);
			// The turn opens its own core scope, so it is not tracked on this
			// request's shorter-lived one.
			host.ctx.waitUntil(
				host.execute(
					scope,
					turnId,
					conversationId,
					{
						...input,
						modelId,
						text:
							decisions +
							(criterion
								? `Start working toward the goal of this chat: ${criterion}`
								: input.resumeWorkItemId
									? `Resume the existing Work Item ${JSON.stringify(input.resumeWorkItemId)} in this conversation. Read it with env.work.get before acting. Use its saved brief, done-when and latest progress. Continue only what is still needed on that Work Item. If it is already running or waiting for someone, report its status and next action rather than starting another run.`
									: (continuation ?? text)) +
							selected.context,
						imageAttachments: selected.images,
					},
					controller,
					input.modelId !== undefined || input.reasoningEffort !== undefined,
				),
			);
			return { turnId, conversationId, seq: started.seq };
		});
	}

	/** The same reading as a message with only this file, before it is sent. */
	async function ownPlanMisses(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<OwnPlanMiss | null> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const { attachments } = await resolveAttachments(
				host.dataPort(scope, "user"),
				[{ outputId }],
				(file, canReadChatUpload) =>
					workspaceImageAttachment(
						host.env.SKILL_ARTIFACTS,
						scope,
						file,
						canReadChatUpload,
						OWN_PLAN_FILE_TYPES["claude-code"],
					),
			);
			return attachments[0]?.ownPlanMisses ?? null;
		});
	}

	return { sendTurn, ownPlanMisses, previewChatScheduleCost };
}
