import { describe, expect, test } from "bun:test";
import {
	type AssistantMessage,
	AssistantMessageEventStream,
	type Message,
} from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ModelPort } from "./model";
import { describeBinding } from "./binding-declarations";
import { toolResult } from "./turn-tool-results";
import { DESCRIBE_BINDING_TOOL, RUN_CODE_TOOL } from "./prompt";
import { turnContext } from "./turn-recovery";
import {
	repeatsFrom,
	workspacePiModel,
	workspacePiModels,
} from "./workspace-pi-model";

function reply(
	content: Parameters<typeof fauxAssistantMessage>[0],
	tokens: number,
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		...fauxAssistantMessage(content),
		stopReason,
		usage: {
			input: tokens,
			output: tokens,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: tokens * 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

/** Ask the adapter for one reply from a provider that answers `replies`. */
async function ask(
	replies: AssistantMessage[],
	extra: Partial<ModelPort> = {},
) {
	const port: ModelPort = {
		id: "faux",
		contextWindow: 128_000,
		maxOutputTokens: 4_000,
		stream() {
			const stream = new AssistantMessageEventStream();
			stream.end(replies.shift()!);
			return stream;
		},
		...extra,
	};
	const recoveries: boolean[] = [];
	const maxTokens: number[] = [];
	let shown = "";
	let failure: { error: string; code?: string | null } | undefined;
	const models = workspacePiModels(
		port,
		async (context, options, recovering) => {
			recoveries.push(recovering);
			maxTokens.push(options.maxTokens);
			return port.stream(context, options);
		},
		async (event) => {
			if (event.type === "text_delta") shown += event.delta;
		},
		async () => {},
		(error, code) => {
			failure = { error, code };
		},
	);
	const model = models.getModel(
		workspacePiModel.provider,
		workspacePiModel.id,
	)!;
	const message = await models
		.stream(model, { messages: [] } as never)
		.result();
	return { message, recoveries, maxTokens, shown, failure };
}

const reasoningOnly = () => reply([fauxThinking("Thinking")], 10, "length");

describe("the admitted model as Pi calls it", () => {
	test("an empty reply is asked for once more and both calls are counted", async () => {
		const { message, recoveries, maxTokens, shown } = await ask([
			reasoningOnly(),
			reply([fauxText("Here it is.")], 5),
		]);
		expect(message.content).toEqual([{ type: "text", text: "Here it is." }]);
		expect(message.usage).toMatchObject({
			input: 15,
			output: 15,
			// How full the chat is: one prompt and one answer, not both calls.
			totalTokens: 15,
		});
		expect(recoveries).toEqual([false, true]);
		expect(maxTokens).toEqual([4_000, 4_000]);
		expect(shown).toBe("Here it is.");
	});

	test("a second empty reply fails instead of finishing the turn empty", async () => {
		const { message } = await ask([reasoningOnly(), reasoningOnly()]);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toStartWith("model returned no answer");
	});

	test("a gateway that ignores the missing tools cannot repeat a tool call", async () => {
		const { message } = await ask(
			[
				reasoningOnly(),
				reply([fauxToolCall(RUN_CODE_TOOL, { code: "x" })], 5, "toolUse"),
			],
			{ id: "gateway/acme" },
		);
		expect(message.stopReason).toBe("error");
	});

	test("a refused credit admission shows the refusal, not the SDK error", async () => {
		const { message, failure } = await ask(
			[
				{
					...reply([], 0, "error"),
					errorMessage: "Connection error.",
				},
			],
			{
				admissionRefusal: () => "Your credits are used up.",
				admissionRefusalCode: () => "monthly_credit_limit_reached",
			},
		);
		expect(message.errorMessage).toBe("Your credits are used up.");
		expect(failure).toEqual({
			error: "Your credits are used up.",
			code: "monthly_credit_limit_reached",
		});
		expect(message).not.toHaveProperty("code");
	});

	test("usage the provider did not report is not measured usage", async () => {
		const { message } = await ask([reply([fauxText("Hi")], 7)], {
			responseMetadata: () => ({ model: "real-model", usageReported: false }),
		});
		expect(message.usage.totalTokens).toBe(0);
		expect(message.model).toBe("real-model");
	});
});

test("a retry drops the summary and old messages but keeps this turn's tool calls", () => {
	const user = (content: string): Message => ({
		role: "user",
		content,
		timestamp: 0,
	});
	const turn = [user("Do it"), reply([fauxToolCall("t", {})], 1, "toolUse")];
	const input = {
		model: { id: "faux" },
		systemPrompt: "sys",
		history: [user("Old 1"), user("Old 2")],
		turn,
		recovering: true,
	};
	const summarized = turnContext({ ...input, priorSummary: "Earlier facts" });
	expect(summarized.messages).toEqual(turn);
	expect(summarized.systemPrompt).not.toContain("Earlier facts");
	expect(turnContext(input).messages).toEqual([user("Old 2"), ...turn]);
});

test("only identical successful binding lookups share a declaration across past turns", () => {
	const text = describeBinding("work")!;
	const lookup = (id: string, value = text) =>
		toolResult(
			{
				type: "toolCall",
				id,
				name: DESCRIBE_BINDING_TOOL,
				arguments: { name: "work" },
			},
			value,
			false,
			0,
		);
	const history = [
		lookup("a"),
		lookup("b"),
		lookup("c", text + " changed"),
		{ ...lookup("d"), isError: true },
		{ ...lookup("e"), toolName: RUN_CODE_TOOL },
	];
	const turn: Message[] = [
		{ role: "user", content: "Describe work", timestamp: 0 },
		reply(
			[
				{
					type: "toolCall",
					id: "f",
					name: DESCRIBE_BINDING_TOOL,
					arguments: { name: "work" },
				},
			],
			1,
			"toolUse",
		),
		lookup("f"),
	];
	const input = {
		model: { id: "faux" },
		systemPrompt: "",
		history,
		turn,
		recovering: false,
	};
	const { messages } = turnContext(input);
	expect(messages[0]).toBe(history[0]);
	expect(messages[1]).toMatchObject({ toolCallId: "b", role: "toolResult" });
	expect(JSON.stringify(messages[1]).length).toBeLessThan(text.length);
	expect(history[1]).toEqual(lookup("b"));
	expect(messages.slice(2)).toEqual([...history.slice(2), ...turn]);
	expect(
		turnContext({ ...input, recovering: true, priorSummary: "summary" })
			.messages,
	).toEqual(turn);
});

test("finds a passage repeated without end, not similar lines", () => {
	const passage =
		"I still can't find the exact text. I'll try to search for it in the file.\n\n";
	const text = `Let me look.\n\n${passage.repeat(12)}`;
	expect(text.slice(0, repeatsFrom(text)!)).toBe(`Let me look.\n\n${passage}`);
	// Cut in the middle of a passage, as text arrives.
	expect(repeatsFrom(text + passage.slice(0, 30))).not.toBeNull();
	expect(repeatsFrom(`Let me look.\n\n${passage.repeat(11)}`)).toBeNull();
	expect(repeatsFrom("| yes | no |     |\n".repeat(60))).toBeNull();
	expect(repeatsFrom("-".repeat(2_000))).toBeNull();
	expect(
		repeatsFrom(
			Array.from(
				{ length: 60 },
				(_, row) => `Box ${row} went to the shelf and was counted.`,
			).join("\n"),
		),
	).toBeNull();
});
