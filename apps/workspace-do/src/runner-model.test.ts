import { describe, expect, test } from "bun:test";
import type { Context } from "@earendil-works/pi-ai";
import { MACHINE_WRITE_INPUT_MAX_CHARS } from "@tedix/api-contract/schemas/machine-constants";
import type { RunnerChatTurnResult } from "@tedix/api-contract/schemas/runner-chat-turn";
import { runnerTurnInput, runnerTurnModel } from "./runner-model";
import { compactionCut } from "./turn-compaction";
import { summarizeHistory } from "./turn-summary";
import { workspacePiModel, workspacePiModels } from "./workspace-pi-model";
import { turnFailure, turnFailureReason } from "./turn-failure";

const context: Context = {
	systemPrompt: "You are the workspace agent.",
	messages: [{ role: "user", content: "Hello?", timestamp: 0 }],
};

function scripted(reads: RunnerChatTurnResult[], modelId?: string) {
	const states: string[] = [];
	const queued: Array<{ system: string; prompt: string }> = [];
	const model = runnerTurnModel({
		modelId,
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
	test.each([
		["tedix_credits_off", "credit_or_plan_limit"],
		["FORBIDDEN", "permission_refused"],
		["model_unavailable", "model_unavailable"],
		["future_refusal", "other"],
		[undefined, "other"],
	])(
		"preserves a %s refusal from queue and read without changing the reply",
		async (code, reason) => {
			for (const phase of ["queue", "read"]) {
				const text =
					"This reply cannot continue. Pick another model and try again.";
				const refused: RunnerChatTurnResult = {
					status: "refused",
					message: text,
					code,
				};
				const port = runnerTurnModel({
					pollMs: () => 1,
					onState() {},
					port: {
						queue: async () =>
							phase === "queue"
								? refused
								: {
										status: "queued",
										callId: "c1",
										machine: "mac",
										online: true,
									},
						read: async () => refused,
					},
				});
				let failure: { message: string; code?: string | null } | undefined;
				const models = workspacePiModels(
					port,
					async (context, options) => port.stream(context, options),
					async () => {},
					async () => {},
					(message, code) => {
						failure = { message, code };
					},
				);
				const reply = await models
					.stream(
						models.getModel(workspacePiModel.provider, workspacePiModel.id)!,
						context,
					)
					.result();
				expect(reply.errorMessage).toBe(text);
				expect(reply).not.toHaveProperty("code");
				expect(failure).toEqual({ message: text, code: code ?? null });
				expect(turnFailureReason({ code: failure?.code, message: text })).toBe(
					reason,
				);
			}
		},
	);
	test("sends the question and returns a reply completed before the first poll", async () => {
		const { model, queued } = scripted([
			{ status: "call", callStatus: "done", result: "Hi there" },
		]);
		const message = await model.stream(context).result();
		expect(queued[0]?.prompt).toContain("Hello?");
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

	test("says when the answering computer loses its connection, and when it is back", async () => {
		const claimed = (connected: boolean): RunnerChatTurnResult => ({
			status: "call",
			callStatus: "claimed",
			connected,
		});
		const lost = [claimed(false), claimed(false), claimed(false)];
		const done: RunnerChatTurnResult = {
			status: "call",
			callStatus: "done",
			result: "Hi",
		};
		const { model, states } = scripted([
			claimed(true),
			...lost,
			claimed(true),
			done,
		]);
		await model.stream(context).result();
		expect(states).toEqual([
			"mac:waiting",
			"mac:answering",
			"mac:away",
			"mac:answering",
		]);
		// A computer that only polls holds no connection and is not "away".
		const polling = scripted([...lost, done]);
		await polling.model.stream(context).result();
		expect(polling.states).toEqual(["mac:waiting", "mac:answering"]);
		// The chat shows the computer's reason, not its general text.
		const stopped = scripted([
			{
				status: "call",
				callStatus: "failed",
				error: "this computer lost its connection to Tedix",
			},
		]);
		const said = (await stopped.model.stream(context).result()).errorMessage!;
		expect(turnFailure(said).error).toBe(said);
	});

	test("sends the chat's pictures by reference, and a scan only to Claude Code", () => {
		const file = (resourceId: string, mimeType: string, size = 10) => ({
			resourceId,
			mimeType,
			size,
			title: `${resourceId}.file`,
		});
		const ask = {
			...context.messages[0]!,
			imageAttachments: [
				file("photo", "image/png"),
				file("scan", "application/pdf"),
				file("huge", "image/png", 9 * 1024 * 1024),
			],
		} as Context["messages"][number];
		// Two messages naming the same files send them once.
		const chat = { ...context, messages: [ask, ask] };
		const claude = runnerTurnInput(chat, false, "claude-code");
		expect(claude.files?.map(({ resourceId }) => resourceId).sort()).toEqual([
			"photo",
			"scan",
		]);
		expect(claude.prompt).toContain('"photo.file" (file');
		expect(claude.prompt).toContain("[1 more attached");
		expect(
			runnerTurnInput(chat, false, "codex").files?.map(({ name }) => name),
		).toEqual(["photo.file"]);
		expect(runnerTurnInput(chat, true).files).toBeUndefined();
	});

	test("identifies the offline computer when the call expires", async () => {
		const { model } = scripted([{ status: "call", callStatus: "expired" }]);
		const message = await model.stream(context).result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("mac");
	});

	test("a large document stays for the follow-up, and a later summary sees its pictures", async () => {
		const { model, queued } = scripted([
			{ status: "call", callStatus: "done", result: "A garden." },
		]);
		const ask = {
			role: "user" as const,
			// The most text one message carries, as it is counted when queued.
			content: "x".repeat(130_000),
			timestamp: 0,
			imageAttachments: [
				{
					resourceId: "photo",
					mimeType: "image/png",
					size: 10,
					title: "photo.png",
				},
			],
		};
		const followUp = {
			role: "user" as const,
			content: "And page two?",
			timestamp: 1,
		};
		const systemPrompt = "s".repeat(35_000);
		expect(
			compactionCut({
				history: [ask],
				userMessage: followUp,
				systemPrompt,
				baseSystemPrompt: systemPrompt,
				model,
			}),
		).toBe(0);
		expect(
			runnerTurnInput({ systemPrompt, messages: [ask, followUp] }).prompt,
		).toContain(ask.content);

		await summarizeHistory(model, [ask], null);
		expect(queued[0]).toMatchObject({ files: [{ resourceId: "photo" }] });
	});

	test("keeps the newest messages when the conversation is too long to send", () => {
		const long = "x".repeat(60_000);
		const input = runnerTurnInput({
			systemPrompt: "sys",
			messages: Array.from({ length: 8 }, (_, i) => ({
				role: "user" as const,
				content: `message-${i} ${long}`,
				timestamp: i,
			})),
		});
		expect(JSON.stringify(input).length).toBeLessThan(
			MACHINE_WRITE_INPUT_MAX_CHARS,
		);
		expect(input.prompt).toContain("message-7");
		expect(input.prompt).not.toContain("message-0");
	});
});
