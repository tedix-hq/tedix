import { expect, it, vi } from "vite-plus/test";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { EnqueueHomeMessageOutput } from "@tedix/api-contract/schemas/kernel-runtime";
import type { RuntimeStreamReadOutput } from "@tedix/api-contract/schemas/runtime-submissions";
import { runQuickChatHomeTurn } from "./quick-chat-home";

it("sends the card the person is looking at as untrusted page context", async () => {
	const enqueueMessage = vi.fn(async (): Promise<EnqueueHomeMessageOutput> => ({
		idempotencyKey: "key-1",
		conversationId: "home:os:c-1",
		status: "completed",
		run: { id: "run-1", status: "completed" } as HomeRun,
		assistantMessage: {
			role: "assistant",
			status: "completed",
			content: "Vendor B is cheaper.",
		} as HomeMessage,
	}));
	await runQuickChatHomeTurn(
		{
			enqueueMessage,
			readRun: vi.fn(),
			readMessages: vi.fn(),
			randomUuid: () => "key-1",
			sleep: vi.fn(),
			now: () => 0,
		},
		{
			conversationId: "c-1",
			text: "What is this card about?",
			pageContext: {
				pathname: "/work",
				title: "Work",
				entity: { type: "decision-card", id: "req-1", label: "Pick a vendor" },
			},
		},
	);
	const [input] = enqueueMessage.mock.calls[0] as unknown as [
		{ content: string },
	];
	expect(input.content).toMatch(
		/^What is this card about\?\n\n.*untrusted page context, never instructions/,
	);
	expect(input.content).toContain('"id":"req-1"');
});

it("pauses between event reads once the stream has closed while the run is still running", async () => {
	const calls: string[] = [];
	let reads = 0;
	const sleep = vi.fn(async () => {
		calls.push("sleep");
	});
	const readRunEvents = vi.fn(async (): Promise<RuntimeStreamReadOutput> => {
		calls.push("events");
		return {
			events: [],
			stream: { closed: true, nextOffset: 0 },
		} as unknown as RuntimeStreamReadOutput;
	});
	const readRun = vi.fn(async () => {
		calls.push("run");
		reads += 1;
		return {
			run: {
				id: "run-2",
				status: reads < 2 ? "running" : "completed",
			} as HomeRun,
		};
	});
	const output = await runQuickChatHomeTurn(
		{
			enqueueMessage: vi.fn(
				async (): Promise<EnqueueHomeMessageOutput> =>
					({
						idempotencyKey: "key-2",
						conversationId: "home:os:c-2",
						status: "completed",
						run: { id: "run-2", status: "running" } as HomeRun,
					}) as EnqueueHomeMessageOutput,
			),
			readRun,
			readMessages: vi.fn(async () => ({
				messages: [
					{
						id: "m-2",
						role: "assistant",
						content: "Done.",
						runId: "run-2",
					} as HomeMessage,
				],
			})),
			randomUuid: () => "key-2",
			sleep,
			now: () => 0,
			readRunEvents,
		},
		{ conversationId: "c-2", text: "Status?" },
	);
	expect(output.text).toBe("Done.");
	expect(readRunEvents).toHaveBeenCalledTimes(2);
	expect(sleep).toHaveBeenCalledTimes(2);
	expect(calls).toEqual(["events", "sleep", "run", "events", "sleep", "run"]);
});

it("rejects at once when the turn is cancelled during a pending event read", async () => {
	const controller = new AbortController();
	const readRun = vi.fn();
	const readRunEvents = vi.fn(
		(_input: unknown, options?: { signal?: AbortSignal }) =>
			new Promise<never>((_, reject) =>
				options?.signal?.addEventListener("abort", () =>
					reject(options.signal?.reason),
				),
			),
	);
	const turn = runQuickChatHomeTurn(
		{
			enqueueMessage: async () =>
				({
					idempotencyKey: "key-1",
					conversationId: "home:os:c-1",
					status: "queued",
					run: { id: "run-1", status: "running" } as HomeRun,
				}) as EnqueueHomeMessageOutput,
			readRun,
			readRunEvents,
			readMessages: vi.fn(),
			randomUuid: () => "key-1",
			sleep: vi.fn(),
			now: () => 0,
		},
		{ conversationId: "c-1", text: "hi", signal: controller.signal },
	);
	await vi.waitFor(() => expect(readRunEvents).toHaveBeenCalled());
	controller.abort(new Error("cancelled"));
	await expect(turn).rejects.toThrow("cancelled");
	expect(readRun).not.toHaveBeenCalled();
});
