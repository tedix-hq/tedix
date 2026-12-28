import { CallNotApplied, parseInput } from "./call-failure";
import {
	CancelWorkCommentWatchSchema,
	FollowWorkSchema,
	TrackWorkDraftSchema,
	UnfollowWorkSchema,
	WatchWorkCommentSchema,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import type { WorkspaceWorkInboxInput } from "@tedix/api-contract/schemas/workspace-work-inbox";
import { workspaceChat } from "./chat";
import { chatSchedules } from "./chat-schedules";
import { workspacePerson } from "./person";
import { savePriorities } from "./person-priorities";
import { workspaceTedi } from "./tedi";
import { readUsageLimits } from "./usage-limits";
import type { BindingDeps } from "./bindings";
import type {
	WorkspaceBindingContext,
	WorkspaceBindingHost,
} from "./workspace-bindings-types";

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
	| "browserApprovalId"
	| "workInboxSender"
	| "workInbox"
	| "usageLimits"
	| "person"
	| "savePriorities"
	| "tedi"
	| "chat"
	| "chatPins"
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
						// One card per target, also when the agent asks again.
						showMoveProposal: ({ targetWorkspaceId, reason }) => {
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
		chatPins:
			directMessage && !policy.shared
				? {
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
