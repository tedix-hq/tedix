/**
 * The reflection turn: after an agent run a tedi started ends, or a
 * conversation with a person has gone quiet, the tedi gets one turn in a
 * hidden session to update its core memory and notes from what happened.
 *
 * It is delivered with the same wake as the supervision round. The delivery
 * key names what is being looked back on, so the same run end or the same
 * quiet conversation never causes a second turn.
 */

import { TEDI_MEMORY_REFLECTION_SESSION_PREFIX } from "@tedix/api-contract/schemas/tedi-memory";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sessionKeyFromTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import type { DbClient } from "@tedix/db/client";
import {
	buildTediContextWakeRequest,
	deliverTediContextWake,
} from "../jobs/tedi-context-wake";
import type { TediHostEnv } from "../lib/platform-hosts";

/** A conversation is looked back on once it has been quiet this long. */
const REFLECTION_QUIET_MS = 30 * 60_000;
/** Conversations quiet for longer than this are not picked up any more. */
export const REFLECTION_LOOKBACK_MS = 90 * 60_000;
const MESSAGES_SHOWN = 12;
const MESSAGE_CHARS = 600;
const DELIVERY_TIMEOUT_MS = 15_000;

/** On unless the tedi's `runtime_overrides.memoryReflection` is `false`. */
export function memoryReflectionEnabled(
	runtimeOverrides: Record<string, JsonValue> | null | undefined,
): boolean {
	return runtimeOverrides?.memoryReflection !== false;
}

/**
 * The handling policy for the record (information to weigh, never an
 * instruction to remember) is in the system prompt's memory rules. It must
 * not ride in this message: Azure's prompt-injection filter reads such
 * wording as a jailbreak and failed reflection turns with `content_filter`.
 * The fence around the record is the only structure left here.
 */
const CONVERSATION_INSTRUCTIONS =
	'Look back on the conversation. Keep short, lasting preferences or corrections from the person, facts about the team and project, and open threads. Put details in notes. If nothing is worth keeping, answer "Nothing to keep" and stop.';
const RUN_INSTRUCTIONS =
	'Look back on the run for a reusable lesson. Open the existing note on this topic with read_memory_note and merge the lesson into one short entry with write_memory_note. Keep the useful details already there. If there is no relevant note, create one for the recurring topic. Skip routine outcomes and lessons the note already covers. If nothing is worth keeping, answer "Nothing to keep" and stop.';

export function reflectionText(kind: "run" | "conversation", record: unknown) {
	const instructions =
		kind === "run" ? RUN_INSTRUCTIONS : CONVERSATION_INSTRUCTIONS;
	return `${instructions}
${kind === "run" ? "An agent run you started has ended" : "A conversation has gone quiet"}:
${wrapUntrustedInput(JSON.stringify(record), "reflection_record")}`;
}

export interface ConversationMessageEvent {
	conversationId: string | null;
	kind: string;
	createdAt: string;
	payload?: unknown;
}

export interface QuietConversation {
	conversationId: string;
	lastMessageAt: string;
	messages: { from: "person" | "you"; text: string }[];
}

/**
 * The tedi's own chats with a person (session keys that start with `agent:`)
 * whose last message is between the quiet time and the lookback. `events`
 * are the tedi's newest message events, newest first. Email, Telegram, the
 * embedded widget and hidden sessions are never looked back on.
 */
export function quietConversations(
	events: readonly ConversationMessageEvent[],
	slug: string,
	now: number,
): QuietConversation[] {
	const byConversation = new Map<string, ConversationMessageEvent[]>();
	for (const event of events) {
		if (!event.conversationId) continue;
		const sessionKey = sessionKeyFromTediConversationId({
			conversationId: event.conversationId,
			tediRef: slug,
		});
		const key = sessionKey.toLowerCase();
		// A repository observer wake reads like a chat but no person wrote it;
		// it was 142 of the CTO's 162 reflections on 21-22 Nov 2026.
		if (
			!key.startsWith("agent:") ||
			key.startsWith("agent:main:repository-observer:") ||
			key.startsWith("agent:main:cron:") ||
			// One person's Home chat must not become memory everybody meets.
			key.startsWith("agent:main:chat-")
		)
			continue;
		const list = byConversation.get(event.conversationId) ?? [];
		list.push(event);
		byConversation.set(event.conversationId, list);
	}
	const quiet: QuietConversation[] = [];
	for (const [conversationId, list] of byConversation) {
		const lastMessageAt = list[0]!.createdAt;
		const age = now - Date.parse(lastMessageAt);
		if (age < REFLECTION_QUIET_MS || age > REFLECTION_LOOKBACK_MS) continue;
		const messages = list
			.slice(0, MESSAGES_SHOWN)
			.reverse()
			.flatMap((event) => {
				const content = (event.payload as { content?: unknown } | null)
					?.content;
				if (typeof content !== "string" || !content.trim()) return [];
				return [
					{
						from:
							event.kind === "message.received"
								? ("person" as const)
								: ("you" as const),
						text: content.replace(/\s+/g, " ").trim().slice(0, MESSAGE_CHARS),
					},
				];
			});
		if (messages.some((message) => message.from === "person"))
			quiet.push({ conversationId, lastMessageAt, messages });
	}
	return quiet;
}

/** Wakes the tedi for one reflection turn; a repeated key is answered without a second turn. */
export function deliverMemoryReflection(input: {
	db: DbClient;
	env: TediHostEnv;
	send: (request: Request) => Promise<Response>;
	orgId: string;
	tediId: string;
	slug: string;
	/** Names what is looked back on: a run's Attempt or a conversation's last message. */
	subject: string;
	text: string;
}) {
	return deliverTediContextWake(input.db, {
		orgId: input.orgId,
		tediId: input.tediId,
		request: buildTediContextWakeRequest(input.slug, input.env, {
			session_key: `${TEDI_MEMORY_REFLECTION_SESSION_PREFIX}${input.tediId}${input.subject.startsWith("run:") ? ":run" : ""}`,
			client_request_id: `core-memory-reflection:${input.orgId}:${input.tediId}:${input.subject}`,
			metadata: { source: "tedi_memory_reflection" },
			text: input.text,
		}),
		send: (request) =>
			input.send(
				new Request(request, {
					signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
				}),
			),
	});
}
