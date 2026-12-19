import { trackWorkspaceWaitUntil } from "./core-store";
import { SqlEventLedger } from "./event-ledger";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import { conversationParticipants } from "./person-chats";
import type { WorkspaceStorage } from "./runtime";
import type { WireEvent } from "./wire-events";

interface EventDependencies {
	ctx: DurableObjectState;
	store: WorkspaceStorage;
	diagnostics(): Partial<WorkspaceLogFields>;
	scheduleAlarm(due: number): Promise<void>;
	recordConversationActivity(event: WireEvent): void;
	push(event: WireEvent): Promise<void>;
	markPersonChats(userIds: string[]): void;
	flushPersonChatsSoon(): void;
	flushActivity(): Promise<void>;
}

export function createWorkspaceEvents(deps: EventDependencies) {
	const { ctx, store } = deps;
	let pushSerial: Promise<void> = Promise.resolve();

	function afterPushes(work: () => Promise<void>): void {
		pushSerial = pushSerial.then(work);
		trackWorkspaceWaitUntil(ctx, pushSerial);
	}

	const events = new SqlEventLedger(store, (event) => {
		deps.recordConversationActivity(event);
		if (
			event.type === "turn.started" ||
			(event.type === "approval.requested" && !event.automatic)
		) {
			const pushDueAt = Date.now() + 1_000;
			if (!store.get<string>("pending-activity-push")) {
				store.put("activity-push-queued-at", Date.now());
				store.put("activity-push-due-at", pushDueAt);
			}
			store.put("pending-activity-push", crypto.randomUUID());
			store.put("activity-push-through-seq", event.seq);
			workspaceLog.info("Workspace activity push scheduled", {
				event: "workspace.activity_push_scheduled",
				latestSeq: event.seq,
				...deps.diagnostics(),
			});
			trackWorkspaceWaitUntil(ctx, deps.scheduleAlarm(pushDueAt));
		}
		// Home lists each participant's chats; they change with these.
		const listed =
			event.type === "turn.started" ||
			event.type === "turn.finished" ||
			event.type === "conversation.updated";
		if (listed)
			deps.markPersonChats(
				conversationParticipants(store, event.conversationId),
			);
		afterPushes(() => deps.push(event));
		// Unread badges and chat notifications read the activity feed. A
		// post, a finished turn and a question go there now instead of
		// waiting for the next keepalive alarm.
		if (
			event.type === "turn.started" ||
			event.type === "turn.finished" ||
			event.type === "approval.requested" ||
			event.type === "agent_run.ended" ||
			event.type === "agent_run.question" ||
			event.type === "reminder.posted"
		)
			trackWorkspaceWaitUntil(ctx, deps.flushActivity());
		else if (listed) deps.flushPersonChatsSoon();
	});

	return { events, afterPushes };
}
