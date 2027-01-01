import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { ModelPort } from "./model";
import {
	RUN_CODE_TOOL,
	DESCRIBE_BINDING_TOOL,
	priorConversation,
} from "./prompt";

export type Outcome = {
	task: string;
	status: "open" | "done" | "blocked" | "waiting";
	evidence: string;
};

const VERIFIED_KEPT = 100;

/** Done items whose quote was found, kept for later turns of the same chat. */
export function keepVerified(verified: Outcome[], items: Outcome[]) {
	const done = items.filter((item) => item.status === "done");
	return [
		...verified.filter((old) => !done.some((item) => item.task === old.task)),
		...done,
	].slice(-VERIFIED_KEPT);
}

/** Keep earlier commitments visible even if an update omits one. A quote
 * ties the claim to an observed result, not a judgment of its correctness. */
export function updateOutcomes(
	previous: Outcome[],
	items: Outcome[],
	messages: Message[],
	/** Their results are from earlier turns, which `messages` may not hold. */
	verified: Outcome[] = [],
) {
	if (previous.some((item, i) => items[i]?.task !== item.task))
		return {
			items: previous,
			error:
				"Keep every task in its original order. Mark cancelled tasks blocked with a reason.",
		};
	const results = messages.flatMap((m) =>
		m.role === "toolResult" && m.toolName === RUN_CODE_TOOL && !m.isError
			? m.content.flatMap((p) =>
					p.type === "text" && !p.text.startsWith("Action result unknown.")
						? [p.text]
						: [],
				)
			: [],
	);
	let error: string | undefined;
	const checked = items.map((item) => {
		const quote = item.evidence.trim();
		if (
			item.status === "open" ||
			(quote &&
				(item.status !== "done" ||
					results.some((text) => text.includes(quote)) ||
					verified.some(
						(old) => old.task === item.task && old.evidence.trim() === quote,
					)))
		)
			return item;
		error =
			"Missing evidence. Quote an existing successful result for completed work or explain a real blocker. Never repeat an action just for evidence.";
		return { ...item, status: "open" as const, evidence: "" };
	});
	return { items: checked, error };
}

/** The raw reason a model reply had nothing to show; the chat words it plainly. */
const NO_ANSWER_PREFIX = "model returned no answer";

export function noAnswerReason(message: AssistantMessage): string {
	const thinking = message.content.some((block) => block.type === "thinking");
	return `${NO_ANSWER_PREFIX}: ${message.model} stopped with "${message.stopReason}" after ${message.usage.output} output tokens${thinking ? ", all of them reasoning" : ""}`;
}

/**
 * Some OpenAI-compatible gateways return an empty completion after a tool
 * result. They recover in text-only mode, without replaying side effects.
 */
export function answersInPlainText(model: Pick<ModelPort, "id">): boolean {
	return model.id.startsWith("gateway/");
}

// Keep the first copy in the stable prefix. Retain every provider call/result
// pair and leave saved history, action results and the active turn untouched.
function replayHistory(history: Message[]): Message[] {
	const seen = new Set<string>();
	const note = "Same declaration as earlier in this conversation.";
	return history.map((message): Message => {
		if (
			message.role !== "toolResult" ||
			message.toolName !== DESCRIBE_BINDING_TOOL ||
			message.isError ||
			message.content.length !== 1
		)
			return message;
		const block = message.content[0];
		if (block?.type !== "text" || block.text.length <= note.length)
			return message;
		if (seen.has(block.text))
			return { ...message, content: [{ type: "text", text: note }] };
		seen.add(block.text);
		return message;
	});
}

/**
 * What a model call reads. After an empty reply it reads less history; this
 * turn stays intact, so the model sees any tool effects it already caused,
 * including holds, and does not repeat them.
 */
export function turnContext(input: {
	model: Pick<ModelPort, "id">;
	systemPrompt: string;
	priorSummary?: string | null;
	history: Message[];
	turn: Message[];
	recovering: boolean;
}): { systemPrompt: string; messages: Message[]; tools: boolean } {
	const { model, systemPrompt, priorSummary, history, turn, recovering } =
		input;
	const messages = [
		...(recovering ? history : replayHistory(history)),
		...turn,
	];
	if (!recovering)
		return {
			systemPrompt: systemPrompt + priorConversation(priorSummary),
			messages,
			tools: true,
		};
	const withoutSummary = Boolean(priorSummary);
	let cut = withoutSummary ? history.length : Math.ceil(history.length / 2);
	while (cut > 0 && messages[cut]?.role === "toolResult") cut += 1;
	const plain = answersInPlainText(model);
	return {
		systemPrompt:
			systemPrompt +
			(plain
				? "\n\nReply in plain text using the available results. Follow the user's requested answer format. Do not call tools. If work is incomplete or waiting for approval, say so."
				: "\n\nKeep reasoning brief and give a visible answer, including anything that is waiting for approval. Do not repeat a tool action that already ran or is waiting.") +
			(withoutSummary
				? " Earlier chat context is unavailable for this reply. If it is needed, tell the person what context to provide before taking action."
				: ""),
		messages: messages.slice(cut),
		tools: !plain,
	};
}

// Only extend a full Pi run when its recent steps produced new results.
// The transcript survives a restart and includes prior runs of this same turn.
export function hasFreshProgress(messages: readonly Message[]): boolean {
	const results = messages.filter(
		(m) => m.role === "toolResult" && m.toolName === RUN_CODE_TOOL,
	);
	const last = messages.at(-1);
	if (
		!last ||
		last !== results.at(-1) ||
		last.role !== "toolResult" ||
		last.isError
	)
		return false;
	const seen = new Set<string>();
	let fresh = 0;
	for (const [index, result] of results.entries()) {
		if (result.role !== "toolResult") continue;
		const text = result.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("")
			.trim();
		if (text.startsWith("Action result unknown.")) return false;
		if (result.isError || !text || seen.has(text)) continue;
		seen.add(text);
		if (index >= results.length - 4) fresh++;
	}
	return fresh >= 2;
}
