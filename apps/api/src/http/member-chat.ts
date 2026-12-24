import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { organizationModelCatalog } from "@tedix/api-contract/utils/runner-providers";
import { type ModelMessage, jsonSchema, streamText, tool } from "ai";
import * as z from "zod";
import { billingPolicyDenialCode } from "../rpc/routers/kernel/billing-reservation";
import { providerKernelModels } from "../rpc/routers/kernel/llm-selection";
import { memberModels, type MemberInferenceContext } from "./member-inference";

const name = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const id = z.string().min(1).max(256);
const text = z.union([
	z.string(),
	z
		.array(z.object({ type: z.literal("text"), text: z.string() }))
		.transform((parts) => parts.map((p) => p.text).join("\n")),
]);
const call = z.object({
	id,
	type: z.literal("function"),
	function: z.object({ name, arguments: z.string() }),
});
const limit = z.number().int().positive().max(128000).optional();
const completion = z.object({
	model: z.string().min(1).max(300),
	messages: z
		.array(
			z.discriminatedUnion("role", [
				z.object({ role: z.literal("system"), content: text }),
				z.object({ role: z.literal("developer"), content: text }),
				z.object({ role: z.literal("user"), content: text }),
				z.object({
					role: z.literal("assistant"),
					content: text.nullish(),
					tool_calls: z.array(call).optional(),
				}),
				z.object({ role: z.literal("tool"), tool_call_id: id, content: text }),
			]),
		)
		.min(1)
		.max(2048),
	tools: z
		.array(
			z.object({
				type: z.literal("function"),
				function: z.object({
					name,
					description: z.string().optional(),
					parameters: z.object({ type: z.literal("object") }).passthrough(),
				}),
			}),
		)
		.max(256)
		.optional(),
	tool_choice: z.enum(["auto", "none", "required"]).optional(),
	stream: z.boolean().default(false),
	stream_options: z.object({ include_usage: z.boolean().optional() }).nullish(),
	n: z.literal(1).optional(),
	max_tokens: limit,
	max_completion_tokens: limit,
	temperature: z.number().min(0).max(2).nullish(),
	top_p: z.number().min(0).max(1).nullish(),
	stop: z.union([z.string(), z.array(z.string()).max(4)]).nullish(),
});

function prompt(input: z.infer<typeof completion>): ModelMessage[] {
	const names = new Map<string, string>();
	return input.messages.map((message): ModelMessage => {
		if (message.role === "tool") {
			const toolName = names.get(message.tool_call_id);
			if (!toolName) throw new Error("Missing tool call");
			names.delete(message.tool_call_id);
			return {
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: message.tool_call_id,
						toolName,
						output: { type: "text", value: message.content },
					},
				],
			};
		}
		if (message.role === "assistant") {
			const calls = (message.tool_calls ?? []).map((c) => {
				names.set(c.id, c.function.name);
				return {
					type: "tool-call" as const,
					toolCallId: c.id,
					toolName: c.function.name,
					input: JSON.parse(c.function.arguments),
				};
			});
			return {
				role: "assistant",
				content: [
					...(message.content
						? [{ type: "text" as const, text: message.content }]
						: []),
					...calls,
				],
			};
		}
		return {
			role: message.role === "developer" ? "system" : message.role,
			content: message.content,
		};
	});
}

const headers = { "Cache-Control": "private, no-store" };
function failure(status: number, code: string) {
	return Response.json(
		{ error: { message: code.replaceAll("_", " "), code, type: code } },
		{ status, headers },
	);
}

export async function memberChat(
	request: Request,
	context: MemberInferenceContext,
) {
	if (
		!request.body ||
		!request.headers.get("content-type")?.startsWith("application/json")
	)
		return failure(400, "invalid_request");
	let input: z.infer<typeof completion>;
	let messages: ModelMessage[];
	try {
		const decoder = new TextDecoder();
		let body = "",
			size = 0;
		for await (const bytes of request.body) {
			size += bytes.byteLength;
			if (size > 2_097_152) return failure(413, "request_too_large");
			body += decoder.decode(bytes, { stream: true });
		}
		input = completion.parse(JSON.parse(body + decoder.decode()));
		messages = prompt(input);
	} catch {
		return failure(400, "invalid_chat_request");
	}
	const { db, env, organizationId, userId } = context;
	if (!(await memberModels(context)).some((m) => m.id === input.model))
		return failure(403, "model_not_allowed");
	const [config, policy] = await Promise.all([
		getPublishedModelCatalog(db),
		getOrganizationRunnerPolicy(db, organizationId),
	]);
	const catalog = organizationModelCatalog(
		config,
		effectiveProviders(policy),
		policy,
	);
	const runId = crypto.randomUUID();
	// Use exactly one fixed route. Its transport admits spend and attributes the
	// provider execution to the member before sending, even if the client leaves.
	const [route] = providerKernelModels(
		env,
		{ organizationId, userId, source: "member-inference", sessionKey: runId },
		catalog,
		catalog.entries.filter((e) => e.ref === input.model),
		policy,
	);
	if (!route?.pricingIdentity || route.modelRef !== input.model)
		return failure(503, "model_unavailable");
	const base = {
		id: `chatcmpl-${runId}`,
		created: Math.floor(Date.now() / 1000),
		model: input.model,
	};
	const cancelled = new AbortController();
	const stream = streamText({
		model: route.model,
		messages,
		maxRetries: 0,
		abortSignal: AbortSignal.any([request.signal, cancelled.signal]),
		maxOutputTokens: input.max_completion_tokens ?? input.max_tokens ?? 4096,
		temperature: input.temperature ?? undefined,
		topP: input.top_p ?? undefined,
		stopSequences:
			typeof input.stop === "string" ? [input.stop] : (input.stop ?? undefined),
		toolChoice: input.tool_choice,
		// Tools are descriptions only. The caller executes them.
		tools: Object.fromEntries(
			(input.tools ?? []).map(({ function: f }) => [
				f.name,
				tool({
					description: f.description,
					inputSchema: jsonSchema(f.parameters),
				}),
			]),
		),
		// Surface only sanitized errors below; provider exceptions can include prompts.
		onError: () => undefined,
	}).fullStream;
	const iterator = stream[Symbol.asyncIterator]();
	const calls: z.infer<typeof call>[] = [];
	let content = "";
	async function* chunks() {
		for (
			let next = await iterator.next();
			!next.done;
			next = await iterator.next()
		) {
			const part = next.value;
			if (part.type === "error") throw part.error;
			if (part.type === "text-delta") {
				if (!input.stream) content += part.text;
				yield { delta: { content: part.text }, finish_reason: null };
			}
			if (part.type === "tool-call") {
				if (
					part.invalid ||
					!input.tools?.some((t) => t.function.name === part.toolName)
				)
					throw new Error("Invalid tool call");
				const item = {
					id: part.toolCallId,
					type: "function" as const,
					function: {
						name: part.toolName,
						arguments: JSON.stringify(part.input),
					},
				};
				calls.push(item);
				yield {
					delta: { tool_calls: [{ index: calls.length - 1, ...item }] },
					finish_reason: null,
				};
			}
			if (part.type === "finish") {
				const { inputTokens, outputTokens } = part.totalUsage;
				if (part.finishReason === "error") throw new Error("Generation failed");
				yield {
					delta: {},
					finish_reason: calls.length
						? "tool_calls"
						: part.finishReason.replaceAll("-", "_"),
					usage: {
						prompt_tokens: inputTokens,
						completion_tokens: outputTokens,
						total_tokens: part.totalUsage.totalTokens,
					},
				};
				return;
			}
		}
		throw new Error("Incomplete generation");
	}
	const parts = chunks();
	try {
		let next = await parts.next();
		if (!input.stream) {
			while (!next.done) {
				const { finish_reason, usage } = next.value;
				if (finish_reason)
					return Response.json(
						{
							...base,
							object: "chat.completion",
							choices: [
								{
									index: 0,
									finish_reason,
									message: {
										role: "assistant",
										content: content || null,
										tool_calls: calls.length ? calls : undefined,
									},
								},
							],
							usage,
						},
						{ headers },
					);
				next = await parts.next();
			}
			return failure(502, "provider_error");
		}
		const encode = new TextEncoder();
		const frame = (choices: unknown[], usage?: unknown) =>
			encode.encode(
				`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, usage })}\n\n`,
			);
		return new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(
						frame([
							{ index: 0, delta: { role: "assistant" }, finish_reason: null },
						]),
					);
				},
				async pull(controller) {
					try {
						if (next.done) return;
						const { delta, finish_reason, usage } = next.value;
						controller.enqueue(frame([{ index: 0, delta, finish_reason }]));
						if (finish_reason) {
							if (input.stream_options?.include_usage)
								controller.enqueue(frame([], usage));
							controller.enqueue(encode.encode("data: [DONE]\n\n"));
							controller.close();
							return;
						}
						next = await parts.next();
					} catch {
						controller.error(new Error("Provider stream interrupted"));
					}
				},
				async cancel() {
					cancelled.abort();
					await iterator.return?.();
				},
			}),
			{ headers: { ...headers, "Content-Type": "text/event-stream" } },
		);
	} catch (error) {
		return billingPolicyDenialCode(error)
			? failure(403, "billing_policy_denied")
			: failure(502, "provider_error");
	}
}
