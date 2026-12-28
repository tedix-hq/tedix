import { expect, it, vi } from "vite-plus/test";
import { fakeWorkspaceChatClient } from "@/components/workspace-chat-test-client";
import type { ChatTurn } from "./workspace-chat-state";
import { sendWorkspaceChatMessage } from "./workspace-chat-messages";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const CHAT = "22222222-2222-4222-8222-222222222222";
const KEY = "33333333-3333-4333-8333-333333333333";

function setup(turnId = "client-turn") {
	const fake = fakeWorkspaceChatClient(null);
	const turn = (item: Partial<ChatTurn>) =>
		fake.set({
			state: {
				...fake.client.getSnapshot().state,
				turns: [
					{
						turnId,
						text: "Summarize",
						reply: "",
						approvals: [],
						status: "running",
						...item,
					} as ChatTurn,
				],
			},
		});
	const deps = {
		workspaceId: async () => WORKSPACE,
		createClient: fake.createClient,
	};
	const sends = () => fake.calls.filter(([name]) => name === "sendTurn");
	return { deps, turn, sends };
}

it("starts a new private chat when none is named, and stays in a named one", async () => {
	const fresh = setup();
	const first = sendWorkspaceChatMessage(fresh.deps, { text: "Summarize" });
	await vi.waitFor(() => expect(fresh.sends()).toHaveLength(1));
	expect(fresh.sends()[0]![1]).toEqual({
		text: "Summarize",
		newConversationId: expect.any(String),
		answerer: "agent",
	});
	fresh.turn({ reply: "Done.", status: "done" });
	await expect(first).resolves.toMatchObject({
		conversationId: expect.stringMatching(`^ws:${WORKSPACE}:`),
		status: "completed",
		content: "Done.",
	});

	const named = setup();
	const second = sendWorkspaceChatMessage(named.deps, {
		text: "More",
		conversationId: `ws:${WORKSPACE}:${CHAT}`,
	});
	await vi.waitFor(() => expect(named.sends()).toHaveLength(1));
	expect(named.sends()[0]![1]).toEqual({ text: "More" });
	named.turn({ reply: "More.", status: "done" });
	await second;
});

it("does not send a message again under the same key", async () => {
	const { deps, turn, sends } = setup(KEY);
	turn({ reply: "Done.", status: "done" });
	await expect(
		sendWorkspaceChatMessage(deps, { text: "Summarize", idempotencyKey: KEY }),
	).resolves.toEqual({
		conversationId: `ws:${WORKSPACE}:${KEY}`,
		runId: KEY,
		status: "completed",
		content: "Done.",
	});
	expect(sends()).toEqual([]);
});
