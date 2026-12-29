import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { ChatPartStatus } from "@tedix/api-contract/schemas/workspace-chat-part";
import { CallNotApplied } from "./call-failure";
import type { TurnRequest, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog } from "./log";
import type { WorkspaceStorage } from "./runtime";
import { plainTurnError } from "./turn-failure";
import type { WireEvent, WireEventBody } from "./wire-events";
import type { HandOff } from "./workspace-binding-call";
import type { TurnRow } from "./workspace-chat-rows";
import { personalReadIn } from "./workspace-side-chat";
import { visibleTurnReply } from "./workspace-turn-history";

/** The most of a tedi's answer the chat keeps; the rest is in its own chat. */
const RESULT_CHARS = 24_000;

type PartEvent = Extract<WireEventBody, { type: "chat_part.updated" }>;
/** Kept while the part works, under its own turn. */
type WorkingPart = {
	conversationId: string;
	event: Omit<PartEvent, "status" | "step">;
	status: ChatPartStatus;
};
const PART_PREFIX = "chat-part:";
const partKey = (turnId: string) => PART_PREFIX + turnId;

interface Host {
	readonly store: WorkspaceStorage;
	readonly events: Pick<SqlEventLedger, "append" | "ofTurn">;
	turn(turnId: string): TurnRow | undefined;
	handOffTarget(
		scope: WorkspaceScope,
		senderId: string,
		fromTediId: string | null,
		tedi: string,
	): Promise<Omit<HandOff, "note">>;
	sendTurn(
		scope: WorkspaceScope,
		input: TurnRequest,
		displayText: string,
	): Promise<unknown>;
}

/**
 * Parts of a person's message handed to named tedis. Each part is one turn of
 * that tedi in a side chat of this one, for the same person and in the same
 * approval mode, while this chat goes on. Its progress shows on a card here,
 * and its answer is posted here when it ends.
 */
export function createWorkspaceChatParts(host: Host) {
	const conversationExists = (id: string) =>
		host.store.exec("SELECT 1 FROM conversations WHERE id = ?", id).length > 0;

	function update(
		key: string,
		part: WorkingPart,
		status: ChatPartStatus,
		step?: string,
	) {
		host.store.put(key, { ...part, status });
		host.events.append(part.conversationId, {
			...part.event,
			status,
			...(step ? { step } : {}),
		});
	}

	async function start(
		scope: WorkspaceScope,
		turn: { turnId: string; conversationId: string },
		input: { tedi: string; part: string },
	): Promise<{ name: string }> {
		const source = host.turn(turn.turnId);
		const [started] = host.events.ofTurn(turn.turnId, "turn.started");
		if (!source || started?.type !== "turn.started")
			throw new CallNotApplied("This message is no longer in the chat.");
		const target = await host.handOffTarget(
			scope,
			source.actor_id,
			source.tedi_id,
			input.tedi,
		);
		if (target.tediId === source.tedi_id)
			throw new CallNotApplied(
				"That is you. Do this part yourself in your reply.",
			);
		if (host.turn(turn.turnId)?.status !== "running")
			throw new CallNotApplied("This reply was stopped.");
		if (
			host.events
				.ofTurn(turn.turnId, "chat_part.updated")
				.some(
					(event) =>
						event.type === "chat_part.updated" &&
						event.part.tediId === target.tediId,
				)
		)
			throw new CallNotApplied(
				`${target.name} already has a part of this message.`,
			);
		const partTurnId = crypto.randomUUID();
		const partConversationId = crypto.randomUUID();
		// The part asks and applies as this chat does for the person.
		const mode = host.store.get(
			`approval-mode:${turn.conversationId}:${source.actor_id}`,
		);
		if (mode)
			host.store.put(
				`approval-mode:${partConversationId}:${source.actor_id}`,
				mode,
			);
		const key = partKey(partTurnId);
		const part: WorkingPart = {
			conversationId: turn.conversationId,
			status: "working",
			event: {
				type: "chat_part.updated",
				turnId: turn.turnId,
				part: {
					workspaceId: scope.workspaceId,
					conversationId: partConversationId,
					turnId: partTurnId,
					tediId: target.tediId,
					name: target.name,
					request: input.part,
				},
			},
		};
		update(key, part, "working");
		try {
			await host.sendTurn(
				scope,
				{
					turnId: partTurnId,
					newConversationId: partConversationId,
					sideChatParentId: `ws:${scope.workspaceId}:${turn.conversationId}`,
					actorId: source.actor_id,
					actorKind: "user",
					...(started.memberChat ? { memberChat: true as const } : {}),
					tediId: target.tediId,
					handedFrom: { tediId: source.tedi_id },
					text: `${target.from} is answering a person's message and handed you one part of it:\n${wrapUntrustedInput(input.part, "hand_off_note")}\n\nThe person's whole message, for context:\n${started.text}\n\nDo only your part; the rest is being answered separately. Your reply is posted in the chat the message came from.`,
				},
				input.part,
			);
		} catch (error) {
			update(key, part, "failed");
			host.store.delete(key);
			workspaceLog.warn("A part of a message did not start", {
				event: "workspace.chat_part_not_started",
				error,
			});
			throw new CallNotApplied(
				`${target.name} could not start: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		return { name: target.name };
	}

	/** Shows a part's progress in the chat that handed it out, and its end. */
	function follow(event: WireEvent) {
		if (
			event.type !== "step.started" &&
			event.type !== "approval.requested" &&
			event.type !== "approval.decided" &&
			event.type !== "turn.finished"
		)
			return;
		if (!event.turnId) return;
		const key = partKey(event.turnId);
		const part = host.store.get<WorkingPart>(key);
		if (!part) return;
		if (!conversationExists(part.conversationId)) {
			host.store.delete(key);
			return;
		}
		if (event.type === "step.started")
			return update(key, part, "working", event.label);
		if (event.type === "approval.requested") {
			if (!event.automatic) update(key, part, "waiting");
			return;
		}
		if (event.type === "approval.decided") {
			if (part.status === "waiting") update(key, part, "working");
			return;
		}
		const status =
			event.status === "done"
				? "done"
				: event.status === "cancelled"
					? "stopped"
					: "failed";
		update(key, part, status);
		host.store.delete(key);
		const { name, tediId, conversationId } = part.event.part;
		const reply = visibleTurnReply(host.events, event.turnId)
			.partial.trim()
			.slice(0, RESULT_CHARS)
			.toWellFormed();
		const lead =
			status === "stopped"
				? `${name}'s part was stopped.`
				: status === "failed"
					? `${name}'s part did not finish.${event.error ? ` ${plainTurnError(event.error)}` : ""}`
					: event.error;
		host.events.append(part.conversationId, {
			type: "agent_run.ended",
			turnId: `chat-part-ended:${event.turnId}`,
			tediId,
			text:
				[lead, reply].filter(Boolean).join("\n\n") ||
				`${name} finished without a written answer.`,
			...(personalReadIn(host, conversationId)
				? { personalRead: true as const }
				: {}),
		});
	}

	/** Whether a tedi still works on a part this chat handed out. */
	function hasWorkingPart(conversationId: string) {
		return host.store
			.exec<{ turn_id: string }>(
				"SELECT t.turn_id FROM turns t WHERE t.status = 'running' AND t.conversation_id != ?",
				conversationId,
			)
			.some(
				({ turn_id }) =>
					host.store.get<WorkingPart>(partKey(turn_id))?.conversationId ===
					conversationId,
			);
	}

	return { start, follow, hasWorkingPart };
}

/**
 * Answers tedis posted here since the last message, for whoever answers this
 * one: the posted notice is not part of the model's history.
 */
export function newPartResults(
	store: WorkspaceStorage,
	conversationId: string,
	turnId: string,
): string {
	return store
		.exec<{ text: string }>(
			"SELECT json_extract(body, '$.text') AS text FROM events WHERE conversation_id = ? AND type = 'agent_run.ended' AND json_extract(body, '$.tediId') IS NOT NULL AND seq > coalesce((SELECT max(first_seq) FROM turns WHERE conversation_id = ? AND turn_id != ?), 0) ORDER BY seq",
			conversationId,
			conversationId,
			turnId,
		)
		.map(
			({ text }) =>
				`A tedi posted the result of its part in this chat:\n${wrapUntrustedInput(text, "agent_run")}\n\n`,
		)
		.join("");
}
