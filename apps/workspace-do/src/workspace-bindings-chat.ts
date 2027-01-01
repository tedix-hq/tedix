import { coreDb } from "@tedix/db/core-store/scope";
import { CHAT_PIN_NOTE_MAX } from "@tedix/api-contract/schemas/workspace-chat-pins";
import { chatPinId, chatPinTarget, findPinnableMessage } from "./chat-pins";
import { z } from "zod";
import { CallNotApplied, parseInput } from "./call-failure";
import {
	CancelWorkCommentWatchSchema,
	FollowWorkSchema,
	TrackWorkDraftSchema,
	UnfollowWorkSchema,
	WatchWorkCommentSchema,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import {
	WorkspaceChatAttentionActionSchema,
	type WorkspaceChatAttentionInput,
} from "@tedix/api-contract/schemas/workspace-chat-attention";
import {
	ChatGroupsChangeSchema,
	type ChatGroup,
} from "@tedix/api-contract/schemas/chat-groups";
import type { WorkspaceWorkInboxInput } from "@tedix/api-contract/schemas/workspace-work-inbox";
import type { PrepareWorkspaceChatCorrection } from "@tedix/api-contract/schemas/workspace-chat-turn";
import { OTHER_MOVE_UNAVAILABLE, workspaceChat, type OtherChat } from "./chat";
import { readReferencedChat } from "./workspace-chat-reference";
import { chatSchedules } from "./chat-schedules";
import { workspacePerson } from "./person";
import { ownPriorities, savePriorities } from "./person-priorities";
import { personSettings } from "./person-settings";
import { workspaceTeam } from "./team";
import { workspaceTedi } from "./tedi";
import { openDraftPreview } from "./workspace-approved-preview";
import { readUsageLimits } from "./usage-limits";
import type { BindingDeps } from "./bindings";
import { personChatsStub } from "./workspace-service-stubs";
import { workspaceSessionAllowed } from "./session-access";
import {
	OrganizeChatSchema,
	chatAddress,
	chatKey,
	otherWorkspaceChats,
} from "./workspace-chat-management";
import type {
	WorkspaceBindingContext,
	WorkspaceBindingHost,
} from "./workspace-bindings-types";

const pinMessageInput = z.strictObject({
	text: z.string().trim().min(3).max(500),
	note: z.string().trim().max(CHAT_PIN_NOTE_MAX).optional(),
	from: z.enum(["person", "reply"]).optional(),
});
const UNKNOWN_CHAT = "Choose a chat from env.chat.listChats.";
const listChatsInput = z.union([
	z.strictObject({ everywhere: z.literal(true) }),
	z.strictObject({
		archived: z.boolean().optional(),
		after: z.string().optional(),
		workspaceId: z.string().min(1).optional(),
	}),
]);

export function workspaceChatBindingDeps(
	host: WorkspaceBindingHost,
	context: WorkspaceBindingContext,
): Pick<
	BindingDeps,
	| "linkWork"
	| "followWork"
	| "unfollowWork"
	| "watchWorkComment"
	| "cancelWorkCommentWatch"
	| "offerWork"
	| "manageWorkspace"
	| "browserApprovalId"
	| "workInboxSender"
	| "workInbox"
	| "organizationRead"
	| "diagnosticsRead"
	| "usageLimits"
	| "person"
	| "priorities"
	| "savePriorities"
	| "settings"
	| "tedi"
	| "chat"
	| "chatManagement"
	| "messagePins"
	| "workAction"
	| "team"
	| "chatSchedules"
	| "scheduleRegistered"
> {
	const { scope, turn, policy, started, accountActor, approvalRequestId } =
		context;
	const [startEvent] = host.events.ofTurn(turn.turnId, "turn.started");
	const directMessage =
		accountActor &&
		policy.personSent &&
		startEvent?.type === "turn.started" &&
		!startEvent.handedFrom &&
		!startEvent.runReport &&
		!startEvent.commandReport &&
		!startEvent.checkoutContinuation &&
		!startEvent.backgroundTask;
	const browserViewer = () =>
		host.browserViewer(
			scope,
			accountActor?.id ?? "",
			turn.turnId,
			turn.conversationId,
			approvalRequestId,
		);
	const chatTitle = (id: string) =>
		host.store.exec<{ title: string | null }>(
			"SELECT title FROM conversations WHERE id = ?",
			id,
		)[0];
	const otherChats = otherWorkspaceChats(
		host.env,
		scope,
		accountActor?.id ?? "",
	);
	/** The person's recent chats in every workspace they can still open. */
	const recentChats = async () => {
		const owner = {
			organizationId: scope.organizationId,
			userId: accountActor?.id ?? "",
		};
		const chats = await personChatsStub(host.env, owner).listPersonChats(owner);
		const open = new Map(
			await Promise.all(
				[...new Set(chats.map((chat) => chat.workspaceId))].map(
					async (workspaceId) =>
						[
							workspaceId,
							await workspaceSessionAllowed(host.env, {
								scope: { ...scope, workspaceId },
								actorId: owner.userId,
								actorKind: "user",
								scopes: null,
							}),
						] as const,
				),
			),
		);
		return chats
			.filter((chat) => open.get(chat.workspaceId))
			.map((chat) => {
				const here = chat.workspaceId === scope.workspaceId;
				return {
					id: here
						? chat.conversationId
						: chatKey(chat.workspaceId, chat.conversationId),
					title: chat.title,
					pinned: chat.pinnedAt !== undefined,
					archived: false,
					current: here && chat.conversationId === turn.conversationId,
				};
			});
	};
	/** Full ids for a group, after each named chat proved to be there. */
	const groupedIds = async (ids: string[]) => {
		const elsewhere = new Map<string, string[]>();
		const full = ids.map((id) => {
			const { workspaceId, chatId, here } = chatAddress(scope, id);
			if (!here)
				elsewhere.set(workspaceId, [
					...(elsewhere.get(workspaceId) ?? []),
					chatId,
				]);
			else if (!chatTitle(chatId)) throw new CallNotApplied(UNKNOWN_CHAT);
			return chatKey(workspaceId, chatId);
		});
		const found = await Promise.all(
			[...elsewhere].map(([workspaceId, chatIds]) =>
				otherChats.exists(workspaceId, chatIds),
			),
		);
		if (found.includes(false)) throw new CallNotApplied(UNKNOWN_CHAT);
		return full;
	};
	/** The model names chats of this workspace; the others are only counted. */
	const shownGroups = (groups: ChatGroup[]) =>
		groups.map(({ id, name, chatIds }) => {
			const chats = chatIds.flatMap((fullId) => {
				if (!fullId.startsWith(chatKey(scope.workspaceId, ""))) return [];
				const chatId = fullId.slice(chatKey(scope.workspaceId, "").length);
				const row = chatTitle(chatId);
				return row ? [{ id: chatId, title: row.title }] : [];
			});
			return {
				id,
				name,
				chats,
				chatsElsewhere: chatIds.filter(
					(fullId) => !fullId.startsWith(chatKey(scope.workspaceId, "")),
				).length,
			};
		});
	return {
		linkWork:
			accountActor && policy.personSent
				? (workItemId) => host.linkConversationWork(scope, turn, workItemId)
				: undefined,
		followWork: directMessage
			? (input) =>
					host.followWork(scope, turn, parseInput(FollowWorkSchema, input))
			: undefined,
		unfollowWork: directMessage
			? (input) =>
					host.unfollowWork(
						turn,
						parseInput(UnfollowWorkSchema, input).workItemId,
					)
			: undefined,
		watchWorkComment: directMessage
			? (input) =>
					host.workCommentWatch.register(
						scope,
						turn,
						parseInput(WatchWorkCommentSchema, input),
					)
			: undefined,
		cancelWorkCommentWatch: directMessage
			? (input) =>
					host.workCommentWatch.cancel(
						turn,
						parseInput(CancelWorkCommentWatchSchema, input),
					)
			: undefined,
		manageWorkspace: directMessage
			? (action) =>
					host.workspaceManagementService().manageWorkspace({
						...scope,
						userId: accountActor.id,
						turnId: turn.turnId,
						action,
					})
			: undefined,
		offerWork:
			accountActor && policy.personSent
				? (input) => {
						const draft = parseInput(TrackWorkDraftSchema, input);
						const offerId = crypto.randomUUID();
						host.store.put(`work-offer:${turn.conversationId}:${offerId}`, {
							draft,
							turnId: turn.turnId,
						});
						host.events.append(turn.conversationId, {
							type: "work.offer",
							turnId: turn.turnId,
							draft,
							offerId,
						});
						return { offerId };
					}
				: undefined,
		browserApprovalId: approvalRequestId,
		workAction:
			accountActor && policy.personSent
				? (action) =>
						host.workspaceWorkAction({
							...scope,
							userId: accountActor.id,
							turnId: turn.turnId,
							action,
						})
				: undefined,
		...(accountActor && policy.personSent && !policy.shared
			? {
					workInboxSender: { ...scope, senderSubject: accountActor.id },
					workInbox: (request: WorkspaceWorkInboxInput) => {
						const api = host.env.API_SERVICE as unknown as {
							workspaceWorkInbox(
								input: WorkspaceWorkInboxInput,
							): Promise<unknown>;
						};
						return api.workspaceWorkInbox(request);
					},
				}
			: {}),
		organizationRead:
			directMessage && accountActor && !policy.shared
				? (read) => {
						const api = host.env.API_SERVICE as unknown as {
							readWorkspaceOrganization(
								input: import("@tedix/api-contract/schemas/workspace-organization").OrganizationRequest,
							): Promise<unknown>;
						};
						const memoryRead =
							read.action === "searchMemory" || read.action === "openMemory";
						if (
							memoryRead &&
							(startEvent.authorKind !== "person" ||
								startEvent.authorId !== accountActor.id ||
								startEvent.fromAppId ||
								startEvent.importedFrom ||
								startEvent.resumedWork ||
								startEvent.retryOfTurnId ||
								startEvent.continueOfTurnId)
						)
							throw new CallNotApplied(
								"Ask for organization memory in a new message you send yourself.",
							);
						return api.readWorkspaceOrganization({
							organizationId: scope.organizationId,
							workspaceId: scope.workspaceId,
							senderSubject: accountActor.id,
							...(memoryRead ? { conversationId: turn.conversationId } : {}),
							read,
						});
					}
				: undefined,
		diagnosticsRead:
			directMessage && accountActor && !policy.shared
				? (read) => {
						const api = host.env.API_SERVICE as unknown as {
							readWorkspaceDiagnostics(
								input: import("@tedix/api-contract/schemas/workspace-diagnostics").DiagnosticsRequest,
							): Promise<unknown>;
						};
						return api.readWorkspaceDiagnostics({
							organizationId: scope.organizationId,
							workspaceId: scope.workspaceId,
							senderSubject: accountActor.id,
							read,
						});
					}
				: undefined,
		usageLimits:
			accountActor && policy.personSent
				? () =>
						readUsageLimits(host.usageService(), {
							...scope,
							userId: accountActor.id,
							turnId: turn.turnId,
						})
				: undefined,
		person:
			accountActor &&
			workspacePerson({
				scope,
				userId: accountActor.id,
				onlyOpenableBySender: () => host.onlyOpenableBy(scope, accountActor.id),
				api: host.personService(),
			}),
		priorities:
			accountActor && policy.personSent
				? async () =>
						ownPriorities(host.env, scope, {
							actorId: accountActor.id,
							// Read live: the workspace may have been shared since the turn began.
							shared: !(await host.onlyOpenableBy(scope, accountActor.id)),
						})
				: undefined,
		savePriorities:
			accountActor && policy.personSent
				? async (input) =>
						savePriorities(host.env, scope, {
							...input,
							actorId: accountActor.id,
							// Read live: the workspace may have been shared since the turn began.
							shared: !(await host.onlyOpenableBy(scope, accountActor.id)),
						})
				: undefined,
		settings:
			directMessage && !policy.shared
				? personSettings({
						scope,
						userId: accountActor.id,
						turnId: turn.turnId,
						approvalId: approvalRequestId,
						onlyOpenableBySender: () =>
							host.onlyOpenableBy(scope, accountActor.id),
						api: host.settingsService(),
					})
				: undefined,
		tedi:
			accountActor && started?.tedi_id
				? workspaceTedi({
						guest: () => host.guestTurn(scope, turn.turnId),
						personalGmail: async (personalEmail) => {
							const rows = await host.accountService().availableConnections?.({
								...scope,
								userId: accountActor.id,
								providerId: "google-gmail",
								personalEmail,
							});
							const matches = rows?.filter(
								(row) =>
									row.providerId === "google-gmail" &&
									row.connectionScope === "personal" &&
									row.connectedForYou,
							);
							return matches?.length === 1
								? matches[0]?.connectionInstanceId
								: undefined;
						},
						browserViewer,
						// Reports and handed-on chats start by themselves, so they ask.
						showDraftPreview:
							startEvent?.type === "turn.started" &&
							!startEvent.handedFrom &&
							!startEvent.runReport &&
							!startEvent.commandReport &&
							!startEvent.backgroundTask
								? async (preview) => {
										// Read live: the workspace may have been shared meanwhile.
										const guest = await host.guestTurn(scope, turn.turnId);
										const revision =
											guest &&
											(await openDraftPreview(
												coreDb(host.env),
												{ ...preview, id: crypto.randomUUID() },
												guest,
											));
										if (!revision) return false;
										// The panel shows it later when no screen is open now.
										await browserViewer().present?.(revision);
										return true;
									}
								: undefined,
						// One card per request, also when the agent asks again.
						requestApproval: async (request, args) => {
							const shown = host.events
								.ofTurn(turn.turnId, "tedi_approval.requested")
								.some(
									(event) =>
										event.type === "tedi_approval.requested" &&
										event.approvalId === request.approvalId,
								);
							if (!shown)
								host.events.append(turn.conversationId, {
									type: "tedi_approval.requested",
									turnId: turn.turnId,
									...request,
								});
							await host.awaitTediApproval(turn, request, args);
						},
					})
				: undefined,
		chat:
			accountActor && policy.personSent
				? workspaceChat({
						handTo: host.mayHandOff(turn.turnId)
							? async (tedi, note) => {
									const handOff = await host.handOffTarget(
										scope,
										accountActor.id,
										started?.tedi_id ?? null,
										tedi,
									);
									// A second call in the same turn replaces the first.
									host.store.put(`hand-off:${turn.turnId}`, {
										...handOff,
										note,
									});
									return handOff;
								}
							: undefined,
						handPart: host.mayHandOff(turn.turnId)
							? (input) => host.startChatPart(scope, turn, input)
							: undefined,
						prepareCorrection: directMessage
							? async ({ turnId, outputId, note }) => {
									const original =
										turnId ??
										host.store.exec<{ turn_id: string }>(
											"SELECT turn_id FROM turns WHERE conversation_id = ? AND status = 'finished' AND length(trim(text)) > 0 AND turn_id != ? ORDER BY first_seq DESC LIMIT 1",
											turn.conversationId,
											turn.turnId,
										)[0]?.turn_id;
									if (!original)
										throw new CallNotApplied(
											"There is no completed answer to correct in this chat.",
										);
									const api = host.env.API_SERVICE as unknown as {
										prepareWorkspaceChatCorrection(
											input: PrepareWorkspaceChatCorrection,
										): Promise<{ form: string }>;
									};
									try {
										return await api.prepareWorkspaceChatCorrection({
											...scope,
											senderSubject: accountActor.id,
											conversationId: turn.conversationId,
											turnId: original,
											outputId,
											note,
										});
									} catch {
										throw new CallNotApplied(
											"Could not prepare the correction. Check that the original answer is in this chat and the person can open the current source.",
										);
									}
								}
							: undefined,
						readChat: (link) =>
							readReferencedChat(host, scope, {
								conversationId: turn.conversationId,
								userId: accountActor.id,
								link,
							}),
						destinations: async () => {
							const result = await host
								.chatDestinationService()
								.listChatDestinations({
									...scope,
									userId: accountActor.id,
								});
							if (result.status === "refused")
								throw new CallNotApplied(result.message);
							return result.items;
						},
						otherChat:
							directMessage && !policy.shared
								? async (chatId) => {
										if (!(await host.onlyOpenableBy(scope, accountActor.id)))
											throw new CallNotApplied(OTHER_MOVE_UNAVAILABLE);
										if (chatId === turn.conversationId) return null;
										const [chat] = host.store.exec<OtherChat>(
											"SELECT id, title FROM conversations WHERE id = ?",
											chatId,
										);
										if (!chat)
											throw new CallNotApplied(
												"Choose a chat from env.chat.listChats in this workspace.",
											);
										return { id: chat.id, title: chat.title };
									}
								: undefined,
						showQuestion: (question) => {
							host.events.append(turn.conversationId, {
								type: "question.asked",
								turnId: turn.turnId,
								question,
							});
						},
						// One card per target, also when the agent asks again.
						showMoveProposal: ({ targetWorkspaceId, reason, otherChat }) => {
							if (otherChat) {
								// Named per turn: declining once must not hide a later request.
								host.events.append(turn.conversationId, {
									type: "other_chat_move.proposed",
									turnId: turn.turnId,
									requestId: `${turn.turnId}:move:${otherChat.id}:${targetWorkspaceId}`,
									conversationId: turn.conversationId,
									chat: { ...otherChat, workspaceId: scope.workspaceId },
									targetWorkspaceId,
									reason,
								});
								return;
							}
							const requestId = `${turn.conversationId}:move:${targetWorkspaceId}`;
							const shown = host.events
								.ofTurn(turn.turnId, "move.proposed")
								.some(
									(event) =>
										event.type === "move.proposed" &&
										event.requestId === requestId,
								);
							if (!shown)
								host.events.append(turn.conversationId, {
									type: "move.proposed",
									turnId: turn.turnId,
									requestId,
									conversationId: turn.conversationId,
									targetWorkspaceId,
									reason,
								});
						},
					})
				: undefined,
		team:
			directMessage && !policy.shared
				? workspaceTeam({
						scope,
						userId: accountActor.id,
						turnId: turn.turnId,
						onlyOpenableBySender: () =>
							host.onlyOpenableBy(scope, accountActor.id),
						api: host.teamService(),
					})
				: undefined,
		// Pins belong to this chat, so a shared workspace has them too.
		messagePins: directMessage
			? {
					async list() {
						const pins = await host.messagePins().list(
							{
								scope,
								actorId: accountActor.id,
								actorKind: "user",
								scopes: null,
							},
							turn.conversationId,
						);
						return pins.map((pin) => ({
							id: chatPinId(pin),
							from: pin.part === "reply" ? "reply" : "person",
							excerpt: pin.excerpt,
							note: pin.note,
							pinnedByYou: pin.pinnedBy === accountActor.id,
						}));
					},
					async pin(input) {
						const asked = parseInput(pinMessageInput, input);
						const target = findPinnableMessage(
							host.store,
							turn.conversationId,
							turn.turnId,
							asked.text,
							asked.from,
						);
						if (!target)
							throw new CallNotApplied(
								"No message in this chat has those words. Quote words from the message itself.",
							);
						await host
							.messagePins()
							.change(accountActor.id, turn.conversationId, {
								...target,
								note: asked.note ?? "",
							});
						return { id: chatPinId(target) };
					},
					async unpin(id) {
						const target = chatPinTarget(id);
						if (!target)
							throw new CallNotApplied(
								"Choose a pin from env.chat.listMessagePins.",
							);
						await host
							.messagePins()
							.change(accountActor.id, turn.conversationId, {
								...target,
								note: null,
							});
						return { unpinApplied: true };
					},
				}
			: undefined,
		chatManagement:
			directMessage && !policy.shared
				? {
						async listChats(input = {}) {
							const request = parseInput(listChatsInput, input);
							if (!(await host.onlyOpenableBy(scope, accountActor.id)))
								throw new CallNotApplied(
									"Chat management requires a private workspace.",
								);
							if ("everywhere" in request) return recentChats();
							const { workspaceId, ...page } = request;
							if (workspaceId && workspaceId !== scope.workspaceId)
								return (
									await otherChats.list(workspaceId, {
										...page,
										after: page.after && chatAddress(scope, page.after).chatId,
									})
								).map((chat) => ({ ...chat, current: false }));
							return host.chatManagement
								.listChats(accountActor.id, page)
								.map((chat) => ({
									...chat,
									current: chat.id === turn.conversationId,
								}));
						},
						async organize(input) {
							const change = parseInput(OrganizeChatSchema, input);
							if (!(await host.onlyOpenableBy(scope, accountActor.id)))
								throw new CallNotApplied(
									"Chat management requires a private workspace.",
								);
							const { workspaceId, chatId, here } = chatAddress(
								scope,
								change.id,
							);
							return here
								? host.chatManagement.organizeChat(
										scope,
										accountActor.id,
										{ ...change, id: chatId },
										turn.conversationId,
									)
								: otherChats.organize(workspaceId, { ...change, id: chatId });
						},
						async attention(type, input) {
							const action = parseInput(WorkspaceChatAttentionActionSchema, {
								...(input as object | undefined),
								type,
							});
							if (!(await host.onlyOpenableBy(scope, accountActor.id)))
								throw new CallNotApplied(
									"Read state and notifications require a private workspace.",
								);
							if (
								"chatId" in action &&
								action.chatId &&
								(("workspaceId" in action &&
									action.workspaceId &&
									action.workspaceId !== scope.workspaceId) ||
									!host.store.exec(
										"SELECT 1 FROM conversations WHERE id = ?",
										action.chatId,
									).length)
							)
								throw new CallNotApplied(
									"Choose a chat from env.chat.listChats in this workspace.",
								);
							const api = host.env.API_SERVICE as unknown as {
								workspaceChatAttention(
									input: WorkspaceChatAttentionInput,
								): Promise<unknown>;
							};
							const result = await api.workspaceChatAttention({
								organizationId: scope.organizationId,
								workspaceId: scope.workspaceId,
								senderSubject: accountActor.id,
								action,
							});
							if (
								action.type === "test_notification" &&
								result &&
								typeof result === "object" &&
								"status" in result &&
								result.status === "push_disabled"
							)
								throw new CallNotApplied(
									"Push notifications are not configured for this installation. No test notification was sent.",
								);
							return result;
						},
						async groups() {
							if (!(await host.onlyOpenableBy(scope, accountActor.id)))
								throw new CallNotApplied(
									"Chat folders require a private workspace.",
								);
							const owner = {
								organizationId: scope.organizationId,
								userId: accountActor.id,
							};
							return shownGroups(
								(await personChatsStub(host.env, owner).personChatGroups(owner))
									.groups,
							);
						},
						async changeGroups(input) {
							const change = parseInput(ChatGroupsChangeSchema, input);
							if (!(await host.onlyOpenableBy(scope, accountActor.id)))
								throw new CallNotApplied(
									"Chat folders require a private workspace.",
								);
							const owner = {
								organizationId: scope.organizationId,
								userId: accountActor.id,
							};
							const result = await personChatsStub(
								host.env,
								owner,
							).changePersonChatGroups(
								owner,
								"chatIds" in change && change.chatIds
									? {
											...change,
											chatIds: await groupedIds(change.chatIds),
										}
									: change,
							);
							if (result.refused) throw new CallNotApplied(result.refused);
							return shownGroups(result.groups);
						},
						async list() {
							if (!(await host.onlyOpenableBy(scope, accountActor.id)))
								throw new CallNotApplied(
									"Chat pins require a private workspace.",
								);
							return host.store
								.exec<{ id: string; title: string | null }>(
									"SELECT id,title FROM conversations WHERE pinned_at IS NOT NULL AND archived_at IS NULL",
								)
								.map((row) => ({
									...row,
									current: row.id === turn.conversationId,
								}));
						},
						async unpin(id) {
							if (
								typeof id !== "string" ||
								!(await host.onlyOpenableBy(scope, accountActor.id))
							)
								throw new CallNotApplied(
									"Choose a pinned chat in your private workspace.",
								);
							const [row] = host.store.exec<{ id: string }>(
								"SELECT id FROM conversations WHERE id = ? AND pinned_at IS NOT NULL AND archived_at IS NULL",
								id,
							);
							if (!row) return { unpinApplied: false };
							host.pinConversation(scope, {
								conversationId: id,
								pinned: false,
							});
							return { unpinApplied: true };
						},
					}
				: undefined,
		chatSchedules:
			accountActor && policy.personSent && started
				? chatSchedules(
						host.store,
						{
							turnId: turn.turnId,
							conversationId: turn.conversationId,
							actorId: accountActor.id,
							tediId: started.tedi_id,
							createdBy: "agent",
							workspaceId: scope.workspaceId,
						},
						async (dueAt) => {
							await host.scheduleAlarm(dueAt);
							host.conversationRow(turn.conversationId);
						},
					)
				: undefined,
		scheduleRegistered: (run) => {
			host.store.put("activity-scope", scope);
			host.events.append(turn.conversationId, {
				type: "schedule.registered",
				turnId: turn.turnId,
				...run,
			});
		},
	};
}
