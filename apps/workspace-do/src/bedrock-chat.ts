/**
 * Chat on an organization's own Amazon Bedrock key. The chat loop speaks
 * OpenAI Chat Completions; Bedrock's Converse API takes another shape. These
 * functions translate a request into a Converse call and the reply back into
 * the one chunk the loop reads, the way the own Workers AI key path does.
 * https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html
 */

interface ChatMessage {
	role?: string;
	content?: unknown;
	tool_calls?: Array<{
		id?: string;
		function?: { name?: string; arguments?: string };
	}>;
	tool_call_id?: string;
}

interface ChatRequest {
	messages?: ChatMessage[];
	tools?: Array<{
		function?: { name?: string; description?: string; parameters?: unknown };
	}>;
	max_tokens?: number;
	max_completion_tokens?: number;
	temperature?: number;
	reasoning_effort?: string;
}

type ConverseBlock =
	| { text: string }
	| { toolUse: { toolUseId: string; name: string; input: unknown } }
	| {
			toolResult: {
				toolUseId: string;
				content: Array<{ text: string }>;
			};
	  };

export interface ConverseRequest {
	messages: Array<{ role: "user" | "assistant"; content: ConverseBlock[] }>;
	system?: Array<{ text: string }>;
	inferenceConfig?: { maxTokens?: number; temperature?: number };
	additionalModelRequestFields?: Record<string, unknown>;
	toolConfig?: {
		tools: Array<{
			toolSpec: {
				name: string;
				description?: string;
				inputSchema: { json: unknown };
			};
		}>;
	};
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) =>
			part && typeof part === "object" && "text" in part
				? String((part as { text: unknown }).text)
				: "",
		)
		.filter(Boolean)
		.join("\n");
}

function parseArguments(raw: string | undefined): unknown {
	try {
		const parsed: unknown = JSON.parse(raw || "{}");
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

/**
 * Converse wants user and assistant turns to alternate, and tool results in a
 * user turn, so adjacent messages of one role merge. Empty text is dropped:
 * Converse refuses a blank text block.
 */
export function converseRequestFromChat(
	body: ChatRequest,
	modelId?: string,
): ConverseRequest {
	const system: Array<{ text: string }> = [];
	const messages: ConverseRequest["messages"] = [];
	const push = (role: "user" | "assistant", block: ConverseBlock) => {
		const last = messages.at(-1);
		if (last?.role === role) last.content.push(block);
		else messages.push({ role, content: [block] });
	};
	for (const message of body.messages ?? []) {
		if (message.role === "system" || message.role === "developer") {
			const text = textOf(message.content);
			if (text) system.push({ text });
		} else if (message.role === "tool") {
			push("user", {
				toolResult: {
					toolUseId: message.tool_call_id ?? "",
					content: [{ text: textOf(message.content) || "(no output)" }],
				},
			});
		} else if (message.role === "assistant") {
			const text = textOf(message.content);
			if (text) push("assistant", { text });
			for (const call of message.tool_calls ?? [])
				push("assistant", {
					toolUse: {
						toolUseId: call.id ?? "",
						name: call.function?.name ?? "",
						input: parseArguments(call.function?.arguments),
					},
				});
		} else {
			const text = textOf(message.content);
			if (text) push("user", { text });
		}
	}
	const maxTokens = body.max_completion_tokens ?? body.max_tokens;
	const effort = body.reasoning_effort;
	const additionalModelRequestFields = effort
		? modelId?.includes("openai.gpt-") && !modelId.includes("gpt-oss")
			? { reasoning: { effort } }
			: modelId?.includes("amazon.nova-2")
				? {
						reasoningConfig:
							effort === "none"
								? { type: "disabled" }
								: { type: "enabled", maxReasoningEffort: effort },
					}
				: { reasoning_effort: effort }
		: undefined;
	const tools = (body.tools ?? []).flatMap((tool) =>
		tool.function?.name
			? [
					{
						toolSpec: {
							name: tool.function.name,
							...(tool.function.description
								? { description: tool.function.description }
								: {}),
							inputSchema: { json: tool.function.parameters ?? {} },
						},
					},
				]
			: [],
	);
	return {
		messages,
		...(additionalModelRequestFields ? { additionalModelRequestFields } : {}),
		...(system.length ? { system } : {}),
		...(maxTokens !== undefined || body.temperature !== undefined
			? {
					inferenceConfig: {
						...(maxTokens !== undefined ? { maxTokens } : {}),
						...(body.temperature !== undefined
							? { temperature: body.temperature }
							: {}),
					},
				}
			: {}),
		...(tools.length ? { toolConfig: { tools } } : {}),
	};
}

interface ConverseResponse {
	output?: {
		message?: {
			content?: Array<{
				text?: string;
				toolUse?: { toolUseId?: string; name?: string; input?: unknown };
				reasoningContent?: { reasoningText?: { text?: string } };
			}>;
		};
	};
	stopReason?: string;
	usage?: {
		inputTokens?: number;
		outputTokens?: number;
		cacheReadInputTokens?: number;
		cacheWriteInputTokens?: number;
	};
}

/** The reply as the single Chat Completions chunk the loop reads. */
export function chatStreamFromConverse(
	reply: ConverseResponse,
	model: string,
): { response: Response; inputTokens: number; outputTokens: number } {
	const blocks = reply.output?.message?.content ?? [];
	const toolCalls = blocks.flatMap((block) =>
		block.toolUse
			? [
					{
						index: 0,
						id:
							block.toolUse.toolUseId ??
							`call_${crypto.randomUUID().replaceAll("-", "")}`,
						type: "function",
						function: {
							name: block.toolUse.name ?? "",
							arguments: JSON.stringify(block.toolUse.input ?? {}),
						},
					},
				]
			: [],
	);
	toolCalls.forEach((call, index) => {
		call.index = index;
	});
	const reasoning = blocks
		.map((block) => block.reasoningContent?.reasoningText?.text ?? "")
		.join("");
	// Some Converse models put their reasoning at the start of ordinary text.
	// If the token limit cuts it short, none of that block is an answer.
	const content = blocks
		.map((block) => block.text ?? "")
		.join("")
		.replace(/^(?:\s*<thinking>[\s\S]*?(?:<\/thinking>|$))+\s*/, "");
	const inputTokens = reply.usage?.inputTokens ?? 0;
	const outputTokens = reply.usage?.outputTokens ?? 0;
	const finish = toolCalls.length
		? "tool_calls"
		: reply.stopReason === "max_tokens"
			? "length"
			: "stop";
	const chunk = {
		id: crypto.randomUUID(),
		model,
		choices: [
			{
				index: 0,
				delta: {
					role: "assistant",
					content,
					...(reasoning ? { reasoning_content: reasoning } : {}),
					...(toolCalls.length ? { tool_calls: toolCalls } : {}),
				},
				finish_reason: finish,
			},
		],
		usage: {
			prompt_tokens: inputTokens,
			completion_tokens: outputTokens,
			total_tokens: inputTokens + outputTokens,
		},
	};
	return {
		inputTokens,
		outputTokens,
		response: new Response(
			`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
			{
				headers: { "content-type": "text/event-stream" },
			},
		),
	};
}
