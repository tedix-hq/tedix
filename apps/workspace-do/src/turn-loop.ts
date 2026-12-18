/**
 * One chat turn: stream the model, run its code in the sandbox, feed results
 * back, until it answers. Pure: every side effect goes through a port, so
 * the same loop runs inside the Durable Object, in a facet, or in a test.
 */
import {
	type AssistantMessage,
	type Message,
	type Tool,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
} from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { CallRefusedError } from "@tedix/agent-governance/wrap-binding";
import { callFailureText } from "./call-failure";
import { describeBinding } from "./declarations";
import type { ModelPort } from "./model";
import type {
	WorkspaceImageAttachment,
	WorkspaceToolResultMessage,
	WorkspaceUserMessage,
} from "./attachments";
import type { TurnUsage } from "./wire";
import {
	CONTINUE_AFTER_REVIEW_TOOL,
	DESCRIBE_BINDING_TOOL,
	priorConversation,
	RUN_CODE_TOOL,
} from "./prompt";
import type { SandboxRunResult, WorkspaceEventInput } from "./runtime";

export const MAX_STEPS = 24;
export const MAX_TOOL_RESULT_CHARS = 32 * 1024;
export const COMPACTION_TRIGGER_RATIO = 0.85;
/** The most characters of a step's code or result that go to the chat. */
export const STEP_DETAIL_CHARS = 4_000;

export interface TurnPorts {
	model: ModelPort;
	prepareMessages?(messages: Message[]): Promise<Message[]>;
	runCode(code: string): Promise<CodeResult>;
	emit(event: Omit<WorkspaceEventInput, "turnId">): void | Promise<void>;
	/** Summarise `messages` into a compaction summary (model call). */
	summarize(
		messages: Message[],
		priorSummary?: string | null,
	): Promise<{ summary: string; usage: Usage | null }>;
	/**
	 * Store progress as it happens: first the compaction and the user's
	 * message, then each model message and each tool result. A turn that is
	 * stopped, fails or is evicted keeps what it already did.
	 */
	save?(progress: TurnProgress): void | Promise<void>;
	beforeModel?(step: number): void;
	/**
	 * Messages the person sent while this turn worked, taken once. The loop
	 * asks after each round of tool results, so the next model call reads
	 * them. The host stores each message as it hands it over, so `save` is
	 * not called for them.
	 */
	takeAdded?(): AddedMessage[] | Promise<AddedMessage[]>;
	signal?: AbortSignal;
	now?: () => number;
}

type CodeResult = SandboxRunResult & {
	imageAttachments?: WorkspaceImageAttachment[];
};

/** A message that joins a turn already running. */
export interface AddedMessage {
	id: string;
	text: string;
	imageAttachments?: WorkspaceImageAttachment[];
}

export interface TurnProgress {
	messages: Message[];
	compaction?: TurnResult["compaction"];
}

export interface TurnInput {
	turnId: string;
	systemPrompt: string;
	priorSummary?: string | null;
	/** Prior conversation after the last compaction, oldest first. */
	history: Message[];
	userText: string;
	imageAttachments?: WorkspaceImageAttachment[];
	resumeStep?: number;
}

export interface TurnResult {
	text: string;
	/** Messages appended this turn (user, assistant, tool results). */
	appended: Message[];
	steps: number;
	usage:
		| (Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite"> & {
				partial: boolean;
		  })
		| null;
	model: string;
	stopReason: "answered" | "step_ceiling" | "aborted";
	/**
	 * Writes that came back "Approval required". The turn does not stop at
	 * them: the person decides on the card while the agent goes on.
	 */
	approvalsRequested: number;
	/** Messages sent while the turn worked that the model read. */
	addedMessages: number;
	/** A staged write that must apply before the requested work can continue. */
	waitForApprovalId?: string;
	/** New compaction summary when the loop compacted before answering. */
	compaction?: {
		summary: string;
		droppedMessages: number;
		retainedMessages: number;
	};
}

export const TURN_TOOLS: Tool[] = [
	{
		name: RUN_CODE_TOOL,
		description:
			"Run a JavaScript module in the workspace sandbox. The module must `export default async (env) => …` and may return a JSON value. Returns the value and console output.",
		parameters: obj({
			code: str({ description: "ES module source" }),
		}),
	},
	{
		name: DESCRIBE_BINDING_TOOL,
		description: "Return the full TypeScript declaration of one env binding.",
		parameters: obj({
			name: str({
				description:
					"outputs | documents | sheets | presentations | apps | resources | accounts | work | views | web | machine | memory",
			}),
		}),
	},
	{
		name: CONTINUE_AFTER_REVIEW_TOOL,
		description:
			"End the turn and resume after this staged change applies. Use only when a remaining step the person requested depends on the saved result.",
		parameters: obj({
			approvalId: str({
				description: "The approvalId returned by the staged write.",
			}),
			reply: str({
				description: "The visible reply, including what still needs to happen.",
			}),
		}),
	},
];

export function estimateTokens(messages: Message[], systemPrompt = ""): number {
	return Math.ceil(estimateContextChars(messages, systemPrompt) / 4);
}

function estimateContextChars(messages: Message[], systemPrompt = ""): number {
	let chars = systemPrompt.length;
	for (const message of messages) {
		chars += JSON.stringify(message).length;
	}
	return chars;
}

function clip(text: string): string {
	return text.length > MAX_TOOL_RESULT_CHARS
		? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n…[truncated ${text.length - MAX_TOOL_RESULT_CHARS} chars]`
		: text;
}

function detail(text: string): string {
	return text.length > STEP_DETAIL_CHARS
		? `${text.slice(0, STEP_DETAIL_CHARS)}\n… ${text.length - STEP_DETAIL_CHARS} more characters not shown`
		: text;
}

function renderRun(result: SandboxRunResult): string {
	const parts: string[] = [];
	if (result.logs.length) parts.push(`console:\n${result.logs.join("\n")}`);
	if (result.ok) {
		parts.push(
			`return value:\n${result.result === undefined ? "(undefined)" : JSON.stringify(result.result, null, 1)}`,
		);
	} else {
		parts.push(`error: ${result.error ?? "unknown"}`);
	}
	return clip(parts.join("\n\n"));
}

function assistantText(message: AssistantMessage): string {
	return message.content
		.filter(
			(block): block is { type: "text"; text: string } => block.type === "text",
		)
		.map((block) => block.text)
		.join("");
}

/** The raw reason a model reply had nothing to show; the chat words it plainly. */
const NO_ANSWER_PREFIX = "model returned no answer";

function noAnswerReason(message: AssistantMessage): string {
	const thinking = message.content.some((block) => block.type === "thinking");
	return `${NO_ANSWER_PREFIX}: ${message.model} stopped with "${message.stopReason}" after ${message.usage.output} output tokens${thinking ? ", all of them reasoning" : ""}`;
}

function toolResult(
	call: ToolCall,
	text: string,
	isError: boolean,
	now: number,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError,
		timestamp: now,
	};
}

/**
 * Give every tool call in `history` a result. A turn that stopped between a
 * model message and its tool results left calls open, and providers reject a
 * call without a result. Discard results whose calls were lost by older
 * compaction cuts; providers reject those too.
 */
export function closeOpenToolCalls(history: Message[]): Message[] {
	const closed: Message[] = [];
	let open: ToolCall[] = [];
	const close = () => {
		for (const call of open)
			closed.push(
				toolResult(
					call,
					"No result: the turn stopped before this call returned. Check whether it took effect before repeating it.",
					true,
					0,
				),
			);
		open = [];
	};
	for (const message of history) {
		if (message.role === "toolResult") {
			if (!open.some((call) => call.id === message.toolCallId)) continue;
			open = open.filter((call) => call.id !== message.toolCallId);
		} else {
			close();
			if (message.role === "assistant")
				open = message.content.filter(
					(block): block is ToolCall => block.type === "toolCall",
				);
		}
		closed.push(message);
	}
	close();
	return closed;
}

function findCompactionBoundary(history: Message[], retainedChars: number) {
	const maxRows = Math.max(2, Math.floor(history.length * 0.3));
	const earliestCut = Math.max(1, history.length - maxRows);
	let cut = history.length;
	while (cut > earliestCut) {
		// A user or assistant message starts a group. Keep that message and
		// its following tool results together, including any synthetic results.
		let start = cut - 1;
		while (start >= earliestCut && history[start]?.role === "toolResult")
			start -= 1;
		if (start < earliestCut) break;

		retainedChars -= estimateContextChars(
			closeOpenToolCalls(history.slice(start, cut)),
		);
		// An oversized newest group goes into the summary in full. In that
		// case there is no raw history before the new user message.
		if (retainedChars < 0) break;
		cut = start;
	}
	return cut;
}

export async function runTurn(
	ports: TurnPorts,
	input: TurnInput,
): Promise<TurnResult> {
	const now = ports.now ?? (() => Date.now());
	const appended: Message[] = [];
	const resumed = input.resumeStep !== undefined;
	let history = input.history;
	let systemPrompt = input.systemPrompt + priorConversation(input.priorSummary);
	let compaction: TurnResult["compaction"];
	let usage: TurnResult["usage"] = null;
	let usagePartial = resumed;
	let model = ports.model.id;
	const updateModel = () => {
		const reportedModel =
			ports.model.responseMetadata?.().model ?? ports.model.id;
		if (reportedModel !== model) {
			model = reportedModel;
			return ports.emit({ type: "model_started", data: { model } });
		}
	};
	const recordUsage = async (next: Usage | null) => {
		await updateModel();
		const metadata = ports.model.responseMetadata?.();
		// Without a provider usage receipt, SDK zeroes are not measured usage.
		if (
			!next ||
			metadata?.usageReported === false ||
			![next.input, next.output, next.cacheRead, next.cacheWrite].every(
				(value) => Number.isFinite(value) && value >= 0,
			) ||
			(!metadata &&
				next.input + next.output + next.cacheRead + next.cacheWrite === 0)
		) {
			usagePartial = true;
		} else {
			usage = {
				input: (usage?.input ?? 0) + next.input,
				output: (usage?.output ?? 0) + next.output,
				cacheRead: (usage?.cacheRead ?? 0) + next.cacheRead,
				cacheWrite: (usage?.cacheWrite ?? 0) + next.cacheWrite,
				partial: usagePartial,
			};
		}
		if (usage) {
			usage = { ...usage, partial: usagePartial };
			await ports.emit({
				type: "usage_updated",
				data: { usage: toTurnUsage(usage) },
			});
		}
	};
	await ports.emit({ type: "model_started", data: { model } });

	const userMessage: WorkspaceUserMessage | undefined = resumed
		? undefined
		: {
				role: "user",
				content: input.userText,
				...(input.imageAttachments?.length
					? { imageAttachments: input.imageAttachments }
					: {}),
				timestamp: now(),
			};
	const inputBudget = ports.model.contextWindow - ports.model.maxOutputTokens;
	const budget = Math.floor(inputBudget * COMPACTION_TRIGGER_RATIO);
	if (
		userMessage &&
		history.length > 0 &&
		estimateTokens([...history, userMessage], systemPrompt) > budget
	) {
		await ports.emit({
			type: "compacting",
			data: { messages: history.length },
		});
		// Reserve room for the fresh user message and the replacement summary
		// as well as the model's answer.
		const summaryWrapper = priorConversation(" ").length - 1;
		const retainedChars =
			Math.min(budget, inputBudget - ports.model.maxOutputTokens) * 4 -
			estimateContextChars([userMessage], input.systemPrompt) -
			summaryWrapper;
		const cut = findCompactionBoundary(history, retainedChars);
		const dropped = history.slice(0, cut);
		const summarized = await ports.summarize(
			closeOpenToolCalls(dropped),
			input.priorSummary,
		);
		await recordUsage(summarized.usage);
		const summary = summarized.summary.trim();
		if (summary) {
			history = history.slice(cut);
			compaction = {
				summary,
				droppedMessages: dropped.length,
				retainedMessages: history.length,
			};
			systemPrompt = input.systemPrompt + priorConversation(summary);
			await ports.emit({ type: "compacted", data: { summary } });
		}
	}
	// Repair only after counting stored rows, since repair can change the length.
	history = closeOpenToolCalls(history);

	const messages = [...history];
	const keep = async (message: Message) => {
		messages.push(message);
		appended.push(message);
		await ports.save?.({ messages: [message] });
	};
	if (userMessage) {
		messages.push(userMessage);
		appended.push(userMessage);
		await ports.save?.({
			messages: [userMessage],
			...(compaction ? { compaction } : {}),
		});
	}

	let steps = (input.resumeStep ?? 1) - 1;
	let finalText = "";
	let stopReason: TurnResult["stopReason"] = "answered";
	let approvalsRequested = 0;
	let addedMessages = 0;
	let waitForApprovalId: string | undefined;
	let recovering = false;

	while (steps < MAX_STEPS) {
		if (ports.signal?.aborted) {
			stopReason = "aborted";
			break;
		}
		steps += 1;
		ports.beforeModel?.(steps);
		await ports.emit({ type: "step_started", data: { step: steps } });
		// Keep this turn intact: the model must see any tool effects it already
		// caused, including holds, so it does not repeat them after the retry.
		const withoutSummary =
			!resumed &&
			recovering &&
			Boolean(compaction?.summary ?? input.priorSummary);
		let cut = withoutSummary
			? history.length
			: recovering && !resumed
				? Math.ceil(history.length / 2)
				: 0;
		while (cut > 0 && messages[cut]?.role === "toolResult") cut += 1;
		const context = cut > 0 ? messages.slice(cut) : messages;
		const modelMessages = ports.prepareMessages
			? await ports.prepareMessages(context)
			: context;
		const stream = ports.model.stream(
			{
				systemPrompt:
					(withoutSummary ? input.systemPrompt : systemPrompt) +
					(recovering
						? "\n\nKeep reasoning brief and give a visible answer, including anything that is waiting for approval. Do not repeat a tool action that already ran or is waiting."
						: "") +
					(withoutSummary
						? " Earlier chat context is unavailable for this reply. If it is needed, tell the person what context to provide before taking action."
						: ""),
				messages: modelMessages,
				tools: TURN_TOOLS,
			},
			{ signal: ports.signal, maxTokens: ports.model.maxOutputTokens },
		);
		let streamedText = "";
		for await (const event of stream) {
			await updateModel();
			if (event.type === "text_delta") {
				streamedText += event.delta;
				await ports.emit({ type: "text_delta", data: { text: event.delta } });
			} else if (event.type === "toolcall_start") {
				// Writing the code can take minutes; the chat shows the step
				// from its first token instead of when the code is complete.
				const call = event.partial.content[event.contentIndex];
				await ports.emit({
					type: "tool_call_started",
					data: {
						step: steps,
						...(call?.type === "toolCall" &&
						call.name === RUN_CODE_TOOL &&
						call.id
							? { toolCallId: call.id }
							: {}),
					},
				});
			}
		}
		const message = await stream.result();
		await recordUsage(message.usage);
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			// A credit refusal reads as the provider SDK's connection error;
			// the person sees why the call was refused instead.
			throw new Error(
				ports.model.admissionRefusal?.() ??
					message.errorMessage ??
					`model stopped with ${message.stopReason}`,
			);
		}
		const calls = message.content.filter(
			(block): block is ToolCall => block.type === "toolCall",
		);
		const text = assistantText(message);
		if (calls.length === 0 && !text.trim() && !streamedText.trim()) {
			if (recovering) throw new Error(noAnswerReason(message));
			recovering = true;
			steps -= 1;
			continue;
		}
		await keep(message);
		if (text && !streamedText) {
			await ports.emit({ type: "text_delta", data: { text } });
		}
		await ports.emit({
			type: "step_finished",
			data: { step: steps, toolCalls: calls.length, usage: message.usage },
		});
		if (calls.length === 0) {
			finalText = text.trim() ? text : streamedText;
			break;
		}
		for (const call of calls) {
			if (ports.signal?.aborted) {
				await keep(
					toolResult(call, "Not run: the turn was stopped.", true, now()),
				);
				continue;
			}
			if (call.name === DESCRIBE_BINDING_TOOL) {
				const name = String(call.arguments?.name ?? "");
				const declaration = describeBinding(name);
				const result = toolResult(
					call,
					declaration ?? `No binding named ${JSON.stringify(name)}.`,
					declaration === null,
					now(),
				);
				await keep(result);
				continue;
			}
			if (call.name === CONTINUE_AFTER_REVIEW_TOOL) {
				const { approvalId, reply } = call.arguments ?? {};
				if (
					calls.length !== 1 ||
					typeof approvalId !== "string" ||
					!approvalId.trim() ||
					typeof reply !== "string" ||
					!reply.trim()
				) {
					await keep(
						toolResult(
							call,
							"Call this tool alone with an approvalId and a reply.",
							true,
							now(),
						),
					);
					continue;
				}
				waitForApprovalId = approvalId;
				finalText = reply;
				await keep(toolResult(call, "End this turn here.", false, now()));
				break;
			}
			if (call.name !== RUN_CODE_TOOL) {
				const result = toolResult(
					call,
					`Unknown tool ${call.name}`,
					true,
					now(),
				);
				await keep(result);
				continue;
			}
			const code: unknown = call.arguments?.code;
			if (typeof code !== "string" || !code.trim()) {
				await keep(
					toolResult(
						call,
						`Not run: ${RUN_CODE_TOOL} needs \`code\`, a string holding an ES module that exports default async (env) => …`,
						true,
						now(),
					),
				);
				continue;
			}
			await ports.emit({
				type: "code_started",
				data: {
					step: steps,
					toolCallId: call.id,
					chars: code.length,
					code: detail(code),
				},
			});
			const started = now();
			// A run that throws instead of answering fails this call only; the
			// model reads why and the turn goes on.
			const run = await ports
				.runCode(code)
				.catch((error: unknown): CodeResult => ({
					ok: false,
					logs: [],
					error: callFailureText(error),
					durationMs: now() - started,
				}));
			// A held write does not end the turn: the model reads the hold in
			// the tool result and goes on with work that does not depend on it.
			const refused = run.error?.startsWith("Approval required");
			if (refused) approvalsRequested += 1;
			const rendered = renderRun(run);
			await ports.emit({
				type: refused ? "approval_required" : "code_finished",
				data: {
					step: steps,
					toolCallId: call.id,
					ok: run.ok,
					durationMs: now() - started,
					...(run.error ? { error: run.error } : {}),
					result: detail(rendered),
				},
			});
			const result: WorkspaceToolResultMessage = toolResult(
				call,
				rendered,
				!run.ok,
				now(),
			);
			if (run.imageAttachments?.length)
				result.imageAttachments = run.imageAttachments;
			await keep(result);
		}
		if (waitForApprovalId) break;
		// What the person sent meanwhile joins this turn before the next model
		// call. Past the step ceiling nothing would read it, so it stays queued.
		if (ports.takeAdded && !ports.signal?.aborted && steps < MAX_STEPS) {
			for (const added of await ports.takeAdded()) {
				const message: WorkspaceUserMessage = {
					role: "user",
					content: added.text,
					...(added.imageAttachments?.length
						? { imageAttachments: added.imageAttachments }
						: {}),
					timestamp: now(),
				};
				messages.push(message);
				appended.push(message);
				addedMessages += 1;
			}
		}
	}
	if (steps >= MAX_STEPS && stopReason === "answered" && !finalText) {
		stopReason = "step_ceiling";
	}
	return {
		text: finalText,
		appended,
		steps,
		usage,
		model,
		stopReason,
		approvalsRequested,
		addedMessages,
		waitForApprovalId,
		compaction,
	};
}

export function toTurnUsage(
	usage: NonNullable<TurnResult["usage"]>,
): TurnUsage {
	return {
		inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
		outputTokens: usage.output,
		cachedInputTokens: usage.cacheRead,
		partial: usage.partial,
	};
}
