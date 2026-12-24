import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { memberChat } from "./member-chat";
import type { MemberInferenceContext } from "./member-inference";

const select = vi.hoisted(() => vi.fn());
vi.mock("../rpc/routers/kernel/llm-selection", () => ({
	providerKernelModels: select,
}));
vi.mock("./member-inference", () => ({
	memberModels: async () => [{ id: "azure-openai/example" }],
}));
vi.mock("@tedix/db/queries/model-catalog", () => ({
	getPublishedModelCatalog: async () => ({ entries: [] }),
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationRunnerPolicy: async () => undefined,
}));
vi.mock("@tedix/api-contract/utils/runner-providers", () => ({
	organizationModelCatalog: (catalog: unknown) => catalog,
}));

const model = "azure-openai/example";
const send = vi.fn<typeof fetch>();
const context = {
	db: {},
	env: {},
	organizationId: "org-a",
	userId: "member",
} as MemberInferenceContext;
function chat(changes: Record<string, unknown> = {}) {
	return memberChat(
		new Request("https://api.example.test/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model,
				messages: [{ role: "user", content: "Hello" }],
				...changes,
			}),
		}),
		context,
	);
}
function response(delta: object, finish = "stop") {
	const chunks = [
		{ choices: [{ index: 0, delta, finish_reason: null }] },
		{
			choices: [{ index: 0, delta: {}, finish_reason: finish }],
			usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
		},
	];
	return new Response(
		chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") +
			"data: [DONE]\n\n",
		{ headers: { "Content-Type": "text/event-stream" } },
	);
}
beforeEach(() => {
	vi.resetAllMocks();
	const provider = createOpenAICompatible({
		name: "example",
		baseURL: "https://example.test/v1",
		fetch: send,
	});
	select.mockReturnValue([
		{ modelRef: model, pricingIdentity: {}, model: provider("example") },
	]);
});
it("refuses unlisted models before transport selection", async () => {
	expect((await chat({ model: "azure-openai/private" })).status).toBe(403);
	expect(select).not.toHaveBeenCalled();
});
it("passes the acting member to billing and returns the provider usage once", async () => {
	send.mockResolvedValue(response({ role: "assistant", content: "Hello!" }));
	const result = await chat();
	expect(await result.json()).toMatchObject({
		choices: [{ message: { content: "Hello!" } }],
		usage: { total_tokens: 8 },
	});
	expect(select.mock.calls[0]?.[1]).toMatchObject({
		organizationId: "org-a",
		userId: "member",
	});
	expect(send).toHaveBeenCalledTimes(1);
});
it("returns tool calls to the client without executing them or replaying the request", async () => {
	send.mockResolvedValue(
		response(
			{
				role: "assistant",
				tool_calls: [
					{
						index: 0,
						id: "call_1",
						type: "function",
						function: { name: "lookup", arguments: "{}" },
					},
				],
			},
			"tool_calls",
		),
	);
	const result = await chat({
		stream: true,
		stream_options: { include_usage: true },
		tools: [
			{
				type: "function",
				function: {
					name: "lookup",
					parameters: { type: "object", properties: {} },
				},
			},
		],
	});
	const body = await result.text();
	expect(body).toContain('"name":"lookup"');
	expect(body).toContain('"finish_reason":"tool_calls"');
	expect(body.match(/"total_tokens":8/g)).toHaveLength(1);
	expect(body).toContain("data: [DONE]");
	expect(send).toHaveBeenCalledTimes(1);
});
it("cancels an interrupted stream without sending another paid request", async () => {
	send.mockResolvedValue(response({ role: "assistant", content: "Hello!" }));
	const result = await chat({ stream: true });
	const reader = result.body!.getReader();
	await reader.read();
	await reader.cancel();
	expect(send).toHaveBeenCalledTimes(1);
	expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});
it("returns a member budget refusal before opening a stream", async () => {
	send.mockRejectedValue(
		new Error(
			"Inference blocked by billing policy: member_monthly_credit_cap_reached",
		),
	);
	expect((await chat({ stream: true })).status).toBe(403);
	expect(send).toHaveBeenCalledTimes(1);
});
