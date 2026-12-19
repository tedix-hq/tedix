import { describe, expect, test } from "bun:test";
import type { Context } from "@earendil-works/pi-ai";
import { MACHINE_WRITE_INPUT_MAX_CHARS } from "@tedix/api-contract/schemas/machine-constants";
import type { RunnerChatTurnResult } from "@tedix/api-contract/schemas/runner-chat-turn";
import { runnerTurnInput, runnerTurnModel } from "./runner-model";

const context: Context = {
	systemPrompt: "You are the workspace agent.",
	messages: [{ role: "user", content: "Hello?", timestamp: 0 }],
};

function scripted(reads: RunnerChatTurnResult[], localModelId?: string) {
	const states: string[] = [];
	const queued: Array<{ system: string; prompt: string }> = [];
	const model = runnerTurnModel({
		localModelId,
		pollMs: () => 1,
		onState: (machine, state) => states.push(`${machine}:${state}`),
		port: {
			queue: async (turn) => {
				queued.push(turn);
				return {
					status: "queued",
					callId: "c1",
					machine: "mac",
					online: false,
				};
			},
			read: async () => reads.shift() ?? { status: "refused", message: "gone" },
		},
	});
	return { model, states, queued };
}

describe("runner turn model", () => {
	test("waits for the computer, then returns its answer without usage", async () => {
		const { model, states, queued } = scripted([
			{ status: "call", callStatus: "pending" },
			{ status: "call", callStatus: "claimed" },
			{ status: "call", callStatus: "done", result: "Hi there" },
		]);
		const message = await model.stream(context).result();
		expect(states).toEqual(["mac:waiting", "mac:answering"]);
		expect(queued[0]?.prompt).toContain("Person: Hello?");
		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "Hi there" }]);
		expect(model.responseMetadata?.().usageReported).toBe(false);
	});

	test("streams new local text once and reports the picker id with no usage", async () => {
		const id = "local-machine/mac/lmstudio/qwen/qwen3-4b-2507";
		const { model, states } = scripted(
			[
				{ status: "call", callStatus: "pending" },
				{ status: "call", callStatus: "claimed", result: "Hello" },
				{ status: "call", callStatus: "claimed", result: "Hello" },
				{ status: "call", callStatus: "done", result: "Hello there" },
			],
			id,
		);
		const stream = model.stream(context);
		const deltas: string[] = [];
		for await (const event of stream)
			if (event.type === "text_delta") deltas.push(event.delta);
		expect(deltas).toEqual(["Hello", " there"]);
		expect(states).toEqual(["mac:waiting", "mac:answering"]);
		expect((await stream.result()).content).toEqual([
			{ type: "text", text: "Hello there" },
		]);
		expect(model.responseMetadata?.()).toEqual({
			model: id,
			usageReported: false,
		});
	});

	test("fails in plain words when the computer never came online", async () => {
		const { model } = scripted([{ status: "call", callStatus: "expired" }]);
		const message = await model.stream(context).result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("did not come online");
	});

	test("keeps the newest messages when the conversation is too long to send", () => {
		const long = "x".repeat(60_000);
		const input = runnerTurnInput({
			systemPrompt: "sys",
			messages: Array.from({ length: 8 }, (_, i) => ({
				role: "user" as const,
				content: `${i} ${long}`,
				timestamp: i,
			})),
		});
		expect(JSON.stringify(input).length).toBeLessThan(
			MACHINE_WRITE_INPUT_MAX_CHARS,
		);
		expect(input.prompt).toContain("Person: 7 ");
		expect(input.prompt).not.toContain("Person: 0 ");
	});
});
