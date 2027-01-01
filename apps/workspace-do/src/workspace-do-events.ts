import { notifiesOnlyOnChange } from "./chat-schedules";
import { wakeChat, wakesChat } from "./chat-states";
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
	/** Sends events to the open chats, in the order given. */
	push(events: readonly WireEvent[]): Promise<void>;
	markPersonChats(userIds: string[]): void;
	flushPersonChatsSoon(): void;
	/** Tells these people their snooze or settle ended. */
	announceChatStates(userIds: string[]): void;
	flushActivity(): Promise<void>;
	/** Shows a tedi's part of a message in the chat that handed it out. */
	followChatPart(event: WireEvent): void;
}

export function createWorkspaceEvents(deps: EventDependencies) {
	const { ctx, store } = deps;
	let pushSerial: Promise<void> = Promise.resolve();

	/** Events that wait for the push under way; they go out in one push. */
	let waiting: WireEvent[] | undefined;

	function afterPushes(work: () => Promise<void>): void {
		// Later events must not join a push that goes out before `work`.
		waiting = undefined;
		pushSerial = pushSerial.then(work);
		trackWorkspaceWaitUntil(ctx, pushSerial);
	}

	/**
	 * A push reads every viewer's access, which takes longer than a model needs
	 * for its next word. One push per event fell behind a long reply, delayed
	 * every other chat of the workspace and kept its events in memory.
	 */
	function pushSoon(event: WireEvent): void {
		if (waiting) {
			waiting.push(event);
			return;
		}
		const events = [event];
		afterPushes(() => {
			if (waiting === events) waiting = undefined;
			return deps.push(events);
		});
		waiting = events;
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
		pushSoon(event);
		// A task that reports only changes waits for its result before it brings
		// a chat back; an unchanged one never does.
		const quiet =
			(event.type === "turn.started" &&
				notifiesOnlyOnChange(store, event.turnId)) ||
			(event.type === "turn.finished" && event.runChanges?.quiet);
		if (wakesChat(event) && !quiet) {
			const woken = wakeChat(store, event.conversationId);
			if (woken.length) deps.announceChatStates(woken);
		}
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
		deps.followChatPart(event);
	});

	return { events, afterPushes };
}
