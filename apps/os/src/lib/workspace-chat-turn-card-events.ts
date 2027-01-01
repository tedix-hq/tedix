import { commandReply } from "@tedix/api-contract/utils/command-reply";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import { savedVerificationNotice } from "./saved-verification-notice";
import type { WorkspaceChatLedgerEvent } from "./workspace-chat-protocol";
import type { ChatConnectionRequest, ChatTurn } from "./workspace-chat-state";
import { turnPlacement } from "./workspace-chat-turn-placement";

type TurnCardEvent = Extract<
	WorkspaceChatLedgerEvent,
	{
		type:
			| `work.${string}`
			| `agent_run.${string}`
			| `investigation.${string}`
			| "chat_part.updated"
			| "reminder.posted"
			| "question.asked"
			| "schedule.registered"
			| "view.shown"
			| "image.shown"
			| "move.proposed"
			| "other_chat_move.proposed"
			| "connections.proposed"
			| "app_draft.staged"
			| "changes.undone"
			| "connection.requested"
			| "conversation.forked"
			| "conversation.summarized"
			| "conversation.cleared"
			| "goal.updated";
	}
>;

export function reduceTurnCardEvent(
	turns: ChatTurn[],
	event: TurnCardEvent,
): ChatTurn[] {
	const place = turnPlacement(turns, event);
	switch (event.type) {
		case "work.card":
			return place(event.turnId)((turn) => {
				const id = event.card.workItemId;
				if ((turn.workCards?.[id]?.seq ?? -1) >= event.seq) return turn;
				return {
					...turn,
					workCards: {
						...turn.workCards,
						[id]: { card: event.card, seq: event.seq },
					},
				};
			});
		case "chat_part.updated":
			return place(event.turnId)((turn) => {
				const { part, status, step, seq } = event;
				if ((turn.parts?.[part.turnId]?.seq ?? -1) >= seq) return turn;
				return {
					...turn,
					parts: { ...turn.parts, [part.turnId]: { part, status, step, seq } },
				};
			});
		case "work.offer":
			return place(event.turnId)((turn) => ({
				...turn,
				workOffers: { ...turn.workOffers, [event.offerId]: event.draft },
			}));
		case "investigation.blocked":
			return place(event.turnId)((turn) =>
				turn.investigationBlock
					? turn
					: {
							...turn,
							investigationBlock: {
								reason: event.reason,
								...(event.offer ? { offer: event.offer } : {}),
							},
						},
			);
		case "investigation.offer_selected":
			return place(event.turnId)((turn) =>
				turn.investigationBlock?.offer?.offerId === event.offerId
					? {
							...turn,
							investigationBlock: {
								...turn.investigationBlock,
								selection: {
									status: event.status,
									...(event.message ? { message: event.message } : {}),
								},
							},
						}
					: turn,
			);
		case "reminder.posted": {
			const { workItemId } = event;
			// Notices saved before the link was structured end with it as Markdown.
			const savedLink = ` [Open Work Item](/work/items/${workItemId}).`;
			const notice = (workItemId &&
				savedVerificationNotice(event.text, workItemId)) || {
				text:
					workItemId && event.text.endsWith(savedLink)
						? event.text.slice(0, -savedLink.length)
						: event.text,
				links: event.links,
				details: event.details,
			};
			return place(event.turnId)((turn) => ({
				...turn,
				...(workItemId ? { noticeWorkItemId: workItemId } : {}),
				noticeLinks: notice.links,
				noticeDetails: notice.details,
				reply: notice.text,
				replyMessageId: event.turnId,
				replyDone: true,
				plainNotice: true,
				status: "done",
				finishedAt: event.at,
			}));
		}
		case "agent_run.ended": {
			// Saved notices contain the whole command result in the text.
			const command =
				!event.workItemId &&
				/^(The background command on [^\n]+? ended\.)\n\n([\s\S]+)$/.exec(
					event.text,
				);
			const answer =
				command && !event.details ? commandReply(command[2]!) : undefined;
			return place(event.turnId)((turn) => ({
				...turn,
				...(event.workItemId && event.title
					? { runReport: { workItemId: event.workItemId, title: event.title } }
					: {}),
				...(event.workItemId ? { noticeWorkItemId: event.workItemId } : {}),
				noticeDetails: answer?.details ?? event.details,
				...(command && { commandSource: command[1] }),
				reply: command ? (answer?.text ?? command[2]!) : event.text,
				replyMessageId: event.turnId,
				replyDone: true,
				// A tedi's own answer reads as its reply; Tedix's words stay plain.
				...(event.tediId
					? { respondingTediId: event.tediId }
					: { plainNotice: true }),
				status: "done",
				finishedAt: event.at,
			}));
		}
		case "question.asked":
			return place(event.turnId)((turn) => ({
				...turn,
				question: event.question,
			}));
		case "agent_run.question":
			return place(event.turnId)((turn) => ({
				...turn,
				agentRunAsk: {
					workItemId: event.workItemId,
					title: event.title,
					executor: event.executor,
				},
				replyDone: true,
				status: "done",
				finishedAt: event.at,
			}));
		case "schedule.registered":
			return place(event.turnId)((turn) =>
				turn.schedules?.some(
					(run) =>
						run.gadgetId === event.gadgetId &&
						run.triggerId === event.triggerId,
				)
					? turn
					: {
							...turn,
							schedules: [
								...(turn.schedules ?? []),
								{
									gadgetId: event.gadgetId,
									triggerId: event.triggerId,
									name: event.name,
								},
							],
						},
			);
		case "view.shown":
			return place(event.turnId)((turn) =>
				turn.views?.some((view) => view.viewId === event.viewId)
					? turn
					: {
							...turn,
							views: [
								...(turn.views ?? []),
								{
									viewId: event.viewId,
									appSlug: event.appSlug,
									resourceUri: event.resourceUri,
									title: event.title,
									toolResult: event.toolResult,
								},
							],
						},
			);
		case "image.shown":
			return place(event.turnId)((turn) =>
				turn.images?.some((image) => image.imageId === event.imageId)
					? turn
					: {
							...turn,
							images: [
								...(turn.images ?? []),
								event.file
									? { imageId: event.imageId, file: event.file }
									: {
											imageId: event.imageId,
											mimeType: event.mimeType ?? "",
											data: event.data ?? "",
										},
							],
						},
			);
		case "move.proposed":
		case "other_chat_move.proposed":
			return place(event.turnId)((turn) => ({
				...turn,
				moveProposals: [
					...(turn.moveProposals ?? []).filter(
						(proposal) => proposal.requestId !== event.requestId,
					),
					{
						requestId: event.requestId,
						conversationId: event.conversationId,
						targetWorkspaceId: event.targetWorkspaceId,
						reason: event.reason,
						...(event.type === "other_chat_move.proposed"
							? { otherChat: event.chat }
							: {}),
					},
				],
			}));
		case "connections.proposed":
			return place(event.turnId)((turn) => ({
				...turn,
				connectionProposals: [
					...(turn.connectionProposals ?? []).filter(
						(proposal) => proposal.requestId !== event.requestId,
					),
					{
						requestId: event.requestId,
						connections: event.connections,
						reason: event.reason,
					},
				],
			}));
		case "changes.undone":
			return place(event.turnId)((turn) => ({
				...turn,
				undoneChanges: [
					...new Set([...(turn.undoneChanges ?? []), ...event.changeIds]),
				],
			}));
		case "app_draft.staged": {
			const { draft } = event;
			const other = (shown: StagedAppDraft) =>
				shown.proposalId !== draft.proposalId;
			const newer = turns.some((turn) =>
				turn.appDrafts?.some(
					(shown) => !other(shown) && shown.sequence > draft.sequence,
				),
			);
			if (newer) return turns;
			// The card moves to the latest reply that changed the draft, where the
			// person is reading.
			return turnPlacement(
				turns.map((turn) =>
					turn.turnId === event.turnId || !turn.appDrafts
						? turn
						: { ...turn, appDrafts: turn.appDrafts.filter(other) },
				),
				event,
			)(event.turnId)((turn) => ({
				...turn,
				appDrafts: [...(turn.appDrafts ?? []).filter(other), draft],
			}));
		}
		case "connection.requested":
			return place(event.turnId)((turn) => {
				const requests = turn.connectionRequests ?? [];
				const existing = requests.find(
					(request) => request.requestId === event.requestId,
				);
				if (
					existing &&
					(!event.reconnect || existing.reconnect) &&
					(!event.resumeRead || existing.resumeRead)
				)
					return turn;
				const request: ChatConnectionRequest = {
					requestId: event.requestId,
					resourceId: event.resourceId,
					resourceName: event.resourceName,
					providerId: event.providerId,
					service: event.service,
					connectionScope: event.connectionScope,
					reason: event.reason ?? existing?.reason,
					reconnect: event.reconnect,
					resumeRead: event.resumeRead,
					connectionInstanceId: event.connectionInstanceId,
				};
				return {
					...turn,
					connectionRequests: existing
						? requests.map((item) => (item === existing ? request : item))
						: [...requests, request],
				};
			});
		case "conversation.forked":
			return place(event.turnId)((turn) => ({
				...turn,
				forkedFrom: {
					conversationId: event.sourceConversationId,
					title: event.sourceTitle,
				},
			}));
		case "conversation.summarized":
			return place(event.turnId)((turn) => ({
				...turn,
				summarizedEarlier: true,
			}));
		case "conversation.cleared":
			return place(event.turnId)((turn) => ({ ...turn, cleared: true }));
		case "goal.updated":
			return place(event.turnId)((turn) =>
				event.ended
					? {
							...turn,
							goalEnd: {
								ended: event.ended,
								...(event.reason ? { reason: event.reason } : {}),
							},
						}
					: turn,
			);
	}
}
