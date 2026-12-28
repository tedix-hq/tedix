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
import { OTHER_MOVE_UNAVAILABLE, workspaceChat, type OtherChat } from "./chat";
import { readReferencedChat } from "./workspace-chat-reference";
import { chatSchedules } from "./chat-schedules";
import { workspacePerson } from "./person";
import { savePriorities } from "./person-priorities";
import { personSettings } from "./person-settings";
import { workspaceTeam } from "./team";
import { workspaceTedi } from "./tedi";
import { readUsageLimits } from "./usage-limits";
import type { BindingDeps } from "./bindings";
import { personChatsStub } from "./workspace-service-stubs";
import { ChatTitleError } from "./workspace-conversation-title";
import type {
	WorkspaceBindingContext,
	WorkspaceBindingHost,
} from "./workspace-bindings-types";

const listChatsInput = z.strictObject({
	archived: z.boolean().optional(),
	after: z.string().optional(),
});
const chatTarget = z.string().min(1);
const organizeInput = z.union([
	z.strictObject({
		id: chatTarget,
		action: z.literal("rename"),
		title: z.string().trim().min(1).max(80),
	}),
	z.strictObject({
		id: chatTarget,
		action: z.enum([
			"pin",
			"archive",
			"restore",
			"stop_reply",
			"regenerate_title",
		]),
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
	| "savePriorities"
	| "settings"
	| "tedi"
	| "chat"
	| "chatManagement"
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
	const groupedId = (id: string) => `ws:${scope.workspaceId}:${id}`;
	const chatTitle = (id: string) =>
		host.store.exec<{ title: string | null }>(
			"SELECT title FROM conversations WHERE id = ?",
			id,
		)[0];
	/** The model names chats of this workspace; the others are only counted. */
	const shownGroups = (groups: ChatGroup[]) =>
		groups.map(({ id, name, chatIds }) => {
			const chats = chatIds.flatMap((fullId) => {
				if (!fullId.startsWith(groupedId(""))) return [];
				const chatId = fullId.slice(groupedId("").length);
				const row = chatTitle(chatId);
				return row ? [{ id: chatId, title: row.title }] : [];
			});
			return {
				id,
				name,
				chats,
				chatsElsewhere: chatIds.filter(
					(fullId) => !fullId.startsWith(groupedId("")),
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
						browserViewer: () =>
							host.browserViewer(
								scope,
								accountActor.id,
								turn.turnId,
								turn.conversationId,
								approvalRequestId,
							),
						// One card per request, also when the agent asks again.
						requestApproval: (request) => {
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
		chatManagement:
			directMessage && !policy.shared
				? {
						async listChats(input = {}) {
							const { archived = false, after = "" } = parseInput(
								listChatsInput,
								input,
							);
							if (!(await host.onlyOpenableBy(scope, accountActor.id)))
								throw new CallNotApplied(
									"Chat management requires a private workspace.",
								);
							return host.store
								.exec<{
									id: string;
									title: string | null;
									pinned_at: string | null;
								}>(
									"SELECT id, title, pinned_at FROM conversations WHERE id > ? AND (archived_at IS NOT NULL) = ? ORDER BY id LIMIT 100",
									after,
									Number(archived),
								)
								.map(({ id, title, pinned_at }) => ({
									id,
									title,
									pinned: pinned_at !== null,
									archived,
									current: id === turn.conversationId,
								}));
						},
						async organize(input) {
							const change = parseInput(organizeInput, input);
							if (!(await host.onlyOpenableBy(scope, accountActor.id)))
								throw new CallNotApplied(
									"Chat management requires a private workspace.",
								);
							const { id: conversationId, action } = change;
							const [row] = host.store.exec<{ archived_at: string | null }>(
								"SELECT archived_at FROM conversations WHERE id = ?",
								conversationId,
							);
							if (!row || (row.archived_at !== null) !== (action === "restore"))
								throw new CallNotApplied(
									"Check the chat list and choose a matching chat.",
								);
							if (change.action === "stop_reply") {
								const [running] = host.store.exec<{ turn_id: string }>(
									"SELECT turn_id FROM turns WHERE conversation_id = ? AND status = 'running' LIMIT 1",
									conversationId,
								);
								if (conversationId === turn.conversationId || !running)
									throw new CallNotApplied(
										"Choose another chat that has a reply running.",
									);
								await host.cancelTurn(scope, running.turn_id);
							} else if (change.action === "rename")
								host.renameConversation(scope, {
									conversationId,
									title: change.title,
								});
							else if (action === "regenerate_title") {
								const title = await host
									.regenerateTitle(scope, {
										conversationId,
										userId: accountActor.id,
									})
									.catch((error: unknown) => {
										throw error instanceof ChatTitleError
											? new CallNotApplied(error.message)
											: error;
									});
								return { id: conversationId, action, title };
							} else if (action === "pin")
								host.pinConversation(scope, { conversationId, pinned: true });
							else
								host.archiveConversation(scope, {
									conversationId,
									archived: action === "archive",
								});
							return { id: conversationId, action };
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
							return api.workspaceChatAttention({
								organizationId: scope.organizationId,
								workspaceId: scope.workspaceId,
								senderSubject: accountActor.id,
								action,
							});
						},
						async groups() {
							if (!(await host.onlyOpenableBy(scope, accountActor.id)))
								throw new CallNotApplied(
									"Chat groups require a private workspace.",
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
									"Chat groups require a private workspace.",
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
											chatIds: change.chatIds.map((id) => {
												if (!chatTitle(id))
													throw new CallNotApplied(
														"Choose a chat from env.chat.listChats in this workspace.",
													);
												return groupedId(id);
											}),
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
