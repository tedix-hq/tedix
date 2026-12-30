/**
 * Ollama's own chat endpoint behind the OpenAI-compatible one the SDKs speak.
 *
 * Ollama's `/v1` takes no context size: it uses its default, 4,096 tokens on
 * most Macs, and drops the rest of a longer request without saying so. Its
 * own `/api/chat` takes the size with the request, and can refuse instead.
 */

type Json = Record<string, unknown>;

const record = (value: unknown): Json =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Json)
		: {};
const list = (value: unknown): Json[] =>
	Array.isArray(value) ? value.map(record) : [];

const SMALL_CONTEXT = 16_384;
export const OLLAMA_CONTEXT = 32_768;
/** Room for an answer when the request names none. */
const ANSWER_TOKENS = 3_000;
/** About what a picture of 1,200 pixels takes. */
const PICTURE_TOKENS = 1_500;
/** The chat's own instructions measure 4.6. */
const CHARS_PER_TOKEN = 4.5;

function plainText(content: unknown): string {
	return typeof content === "string"
		? content
		: list(content)
				.map((part) => (typeof part.text === "string" ? part.text : ""))
				.join("");
}

/** The base64 of a message's pictures; Ollama takes no other address. */
function pictures(content: unknown): string[] {
	return list(content).flatMap((part) => {
		const { url } = record(part.image_url);
		const data = typeof url === "string" ? url.split(";base64,")[1] : undefined;
		return data ? [data] : [];
	});
}

function parsed(value: unknown): unknown {
	if (typeof value !== "string") return value ?? {};
	try {
		return JSON.parse(value || "{}");
	} catch {
		return {};
	}
}

/** The request body for `/api/chat`, from one for `/v1/chat/completions`. */
export function ollamaChatRequest(body: unknown): Json {
	const request = record(body);
	const toolNames = new Map<unknown, unknown>();
	let seen = 0;
	const messages = list(request.messages).map((message) => {
		const images = pictures(message.content);
		seen += images.length;
		const calls = list(message.tool_calls).map((call) => {
			const { name, arguments: input } = record(call.function);
			toolNames.set(call.id, name);
			return { function: { name, arguments: parsed(input) } };
		});
		return {
			role: message.role === "developer" ? "system" : message.role,
			content: plainText(message.content),
			...(images.length ? { images } : {}),
			...(calls.length ? { tool_calls: calls } : {}),
			...(message.role === "tool"
				? { tool_name: toolNames.get(message.tool_call_id) }
				: {}),
		};
	});
	const format = record(request.response_format);
	const chars = JSON.stringify([messages, request.tools ?? []], (key, value) =>
		key === "images" ? undefined : value,
	).length;
	const maxTokens = request.max_completion_tokens ?? request.max_tokens;
	return {
		model: request.model,
		messages,
		stream: request.stream === true,
		truncate: false,
		// Ollama ignores this for a model that never thinks first.
		...(request.reasoning_effort === "none" ? { think: false } : {}),
		...(request.tools ? { tools: request.tools } : {}),
		...(format.type === "json_schema"
			? { format: record(format.json_schema).schema }
			: format.type === "json_object"
				? { format: "json" }
				: {}),
		options: {
			num_ctx:
				chars / CHARS_PER_TOKEN +
					seen * PICTURE_TOKENS +
					(typeof maxTokens === "number" ? maxTokens : ANSWER_TOKENS) <
				SMALL_CONTEXT
					? SMALL_CONTEXT
					: OLLAMA_CONTEXT,
			...(typeof maxTokens === "number" ? { num_predict: maxTokens } : {}),
			...(typeof request.temperature === "number"
				? { temperature: request.temperature }
				: {}),
		},
	};
}

function answerParts(answer: Json, firstCall: number) {
	const message = record(answer.message);
	const calls = list(message.tool_calls).map((call, index) => {
		const { name, arguments: input } = record(call.function);
		return {
			index: firstCall + index,
			id: `call_${crypto.randomUUID()}`,
			type: "function",
			function: { name, arguments: JSON.stringify(input ?? {}) },
		};
	});
	return {
		calls: calls.length,
		content: {
			...(message.content ? { content: message.content } : {}),
			...(message.thinking ? { reasoning: message.thinking } : {}),
			...(calls.length ? { tool_calls: calls } : {}),
		},
	};
}

function ending(answer: Json, calls: number) {
	const input = Number(answer.prompt_eval_count ?? 0);
	const output = Number(answer.eval_count ?? 0);
	return {
		finish_reason:
			answer.done_reason === "length"
				? "length"
				: calls
					? "tool_calls"
					: "stop",
		usage: {
			prompt_tokens: input,
			completion_tokens: output,
			total_tokens: input + output,
		},
	};
}

/** Ollama's answer as `/v1/chat/completions` would have given it. */
export async function ollamaChatResponse(
	response: Response,
	stream: boolean,
): Promise<Response> {
	if (!response.ok || !response.body) return response;
	const envelope = {
		id: `chatcmpl-${crypto.randomUUID()}`,
		created: Math.floor(Date.now() / 1000),
	};
	if (!stream) {
		const answer = record(await response.json());
		const { calls, content } = answerParts(answer, 0);
		const { finish_reason, usage } = ending(answer, calls);
		return Response.json({
			...envelope,
			object: "chat.completion",
			model: answer.model,
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "", ...content },
					finish_reason,
				},
			],
			usage,
		});
	}
	let calls = 0;
	let pending = "";
	const encoder = new TextEncoder();
	const convert = (
		line: string,
		controller: TransformStreamDefaultController<Uint8Array>,
	) => {
		if (!line.trim()) return;
		const answer = record(JSON.parse(line));
		const send = (data: unknown) =>
			controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
		if (answer.error) return send({ error: { message: answer.error } });
		const parts = answerParts(answer, calls);
		calls += parts.calls;
		const { finish_reason, usage } = ending(answer, calls);
		send({
			...envelope,
			object: "chat.completion.chunk",
			model: answer.model,
			choices: [
				{
					index: 0,
					delta: { role: "assistant", ...parts.content },
					finish_reason: answer.done ? finish_reason : null,
				},
			],
			...(answer.done ? { usage } : {}),
		});
		if (answer.done) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
	};
	const sse = new TransformStream<string, Uint8Array>({
		transform(chunk, controller) {
			const lines = (pending + chunk).split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) convert(line, controller);
		},
		flush(controller) {
			convert(pending, controller);
		},
	});
	return new Response(
		response.body
			.pipeThrough(
				new TextDecoderStream() as TransformStream<Uint8Array, string>,
			)
			.pipeThrough(sse),
		{ headers: { "content-type": "text/event-stream" } },
	);
}
