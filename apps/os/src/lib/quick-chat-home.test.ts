import { expect, it, vi } from "vite-plus/test";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { EnqueueHomeMessageOutput } from "@tedix/api-contract/schemas/kernel-runtime";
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
