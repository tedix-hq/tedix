import {
	TrackWorkDraftSchema,
	type TrackWorkDraft,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { unsavableTextError } from "./call-failure";
import { workLinkKey } from "./conversation-work";
import type { WorkspaceScope } from "./env";
import type { ClientFrame } from "./wire-client-frames";
import {
	type ConversationWorkLinkHost,
	createConversationWorkLinks,
} from "./workspace-conversation-work-links";
import {
	type ConversationWorkReportHost,
	flushWorkReports,
	hasPendingWorkReports,
} from "./workspace-conversation-work-reports";

/** Work Items linked to a conversation, and the updates their changes post there. */
export function createWorkspaceConversationWork(
	host: ConversationWorkLinkHost & ConversationWorkReportHost,
) {
	const {
		commentWatch,
		linkConversationWork,
		followWork,
		unfollowWork,
		deliverConversationWorkChanges,
		reconcileConversationWork,
		reconcileDueWorkLinks,
		flushWorkSubscriptions,
		visibleWorkEvents,
		linkedWorkRecipient,
	} = createConversationWorkLinks(host);

	async function flushConversationWork(scope: WorkspaceScope) {
		const nextReconciliation = await reconcileDueWorkLinks(scope);
		// Preserve the next reconciliation even if starting a queued turn fails.
		if (Number.isFinite(nextReconciliation))
			await host.scheduleAlarm(nextReconciliation);
		await flushWorkReports(host, scope, reconcileConversationWork);
		const nextSubscription = await flushWorkSubscriptions();
		const next = Math.min(nextReconciliation, nextSubscription);
		if (Number.isFinite(next)) await host.scheduleAlarm(next);
		return hasPendingWorkReports(host);
	}

	async function trackWork(
		scope: WorkspaceScope,
		frame: Extract<ClientFrame, { type: "track_work" }>,
		userId: string,
	) {
		const offer = host.store.get<{ turnId: string; draft: TrackWorkDraft }>(
			`work-offer:${frame.conversationId}:${frame.offerId}`,
		);
		const source = offer && host.turn(offer.turnId);
		if (
			!offer ||
			!source ||
			source.actor_id !== userId ||
			source.actor_kind !== "user"
		)
			throw new Error("This Work offer belongs to the person who asked");
		host.conversationRow(frame.conversationId);
		const draft = TrackWorkDraftSchema.parse({
			...offer.draft,
			doneWhen: frame.doneWhen,
			...(typeof frame.projectId === "string"
				? { projectId: frame.projectId }
				: {}),
		});
		const textError = unsavableTextError([draft]);
		if (textError) throw new Error(textError);
		const turn = { conversationId: frame.conversationId, turnId: offer.turnId };
		if (host.store.get(workLinkKey(turn.conversationId, frame.offerId))) return;
		const port = host.tenantDataPort(scope, "user", turn);
		const item = await port.trackWork(frame.offerId, draft, userId);
		await linkConversationWork(scope, turn, item.id);
	}

	return {
		commentWatch,
		linkConversationWork,
		followWork,
		unfollowWork,
		deliverConversationWorkChanges,
		reconcileConversationWork,
		visibleWorkEvents,
		linkedWorkRecipient,
		hasPendingWorkReports: (conversationId?: string) =>
			hasPendingWorkReports(host, conversationId),
		flushConversationWork,
		trackWork,
	};
}
