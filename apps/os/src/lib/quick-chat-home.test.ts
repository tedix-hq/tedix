import { expect, it, vi } from "vite-plus/test";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import { runtimeInferenceDenialMessage } from "@tedix/api-contract/schemas/runtime-entitlements";
import { fakeWorkspaceChatClient } from "@/components/workspace-chat-test-client";
import { createQuickChatHome } from "./quick-chat-home";
import type { ChatTurn } from "./workspace-chat-state";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const THREAD = "22222222-2222-4222-8222-222222222222";

function setup(messages: HomeMessage[] = []) {
	const fake = fakeWorkspaceChatClient(null);
	const home = createQuickChatHome({
		workspaceId: async () => WORKSPACE,
		createClient: fake.createClient,
		readOlderMessages: async () => messages,
	});
	const turns = (...items: Array<Partial<ChatTurn>>) =>
		fake.set({
			state: {
				...fake.client.getSnapshot().state,
				turns: items.map(
					(item) =>
						({
							turnId: "client-turn",
							text: "What is this card about?",
							reply: "",
							approvals: [],
							status: "running",
							...item,
						}) as ChatTurn,
				),
			},
		});
	return { fake, home, turns };
}

it("sends a new thread to the private workspace with the page, and streams the reply", async () => {
	const { fake, home, turns } = setup();
	const deltas: string[] = [];
	const answer = home.turn({
		conversationId: THREAD,
		text: "What is this card about?",
		pageContext: {
			pathname: "/work",
			title: "Work",
			entity: { type: "decision-card", id: "req-1", label: "Pick a vendor" },
		},
		onDelta: (text) => deltas.push(text),
	});
	await vi.waitFor(() =>
		expect(fake.calls).toContainEqual([
			"sendTurn",
			{
				text: "What is this card about?",
				newConversationId: THREAD,
				answerer: "agent",
				focus: {
					anchor: "/work",
					label: "Pick a vendor",
					context: expect.stringContaining('"id":"req-1"'),
				},
			},
		]),
	);
	turns({ reply: "Vendor B" });
	turns({ reply: "Vendor B is cheaper.", status: "done" });
	await expect(answer).resolves.toEqual({ text: "Vendor B is cheaper." });
	expect(deltas).toEqual(["Vendor B", " is cheaper."]);
	expect(fake.calls.at(-1)).toEqual(["close"]);
});

it("answers a reply refused for lack of credits with a link to Chat", async () => {
	const { fake, home, turns } = setup();
	const answer = home.turn({ conversationId: THREAD, text: "Send it" });
	await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
	turns({
		status: "error",
		error: runtimeInferenceDenialMessage("monthly_credit_limit_reached"),
		errorKind: "other",
	});
	const { text } = await answer;
	expect(text).toContain(encodeURIComponent(`ws:${WORKSPACE}:${THREAD}`));
	expect(text).not.toContain("monthly_credit_limit_reached");
});

it("links to Chat when the reply waits for an approval, and stops the reply on Stop", async () => {
	const waiting = setup();
	const answer = waiting.home.turn({ conversationId: THREAD, text: "Send it" });
	await vi.waitFor(() => expect(waiting.fake.calls).toHaveLength(1));
	waiting.turns({
		status: "waiting",
		approvals: [
			{
				approvalId: "a1",
				stepId: "s1",
				title: "Creating a new output",
				input: {
					title: "Budget",
					content: { kind: "document", body: "private draft" },
				},
				reason: "Review required",
				requestedAt: "2026-12-29T08:45:00Z",
				decision: null,
			},
		],
	});
	const { text } = await answer;
	expect(text).toContain("Creating a new document: Budget");
	expect(text).not.toContain("private draft");
	expect(text).toContain(encodeURIComponent(`ws:${WORKSPACE}:${THREAD}`));

	const stopped = setup();
	const controller = new AbortController();
	const turn = stopped.home.turn({
		conversationId: THREAD,
		text: "Send it",
		signal: controller.signal,
	});
	await vi.waitFor(() => expect(stopped.fake.calls).toHaveLength(1));
	controller.abort();
	await expect(turn).rejects.toThrow("Aborted");
	expect(stopped.fake.calls).toContainEqual(["cancelTurn", "client-turn"]);
});

it("shows a thread from before as an older chat and starts nothing in it", async () => {
	const { fake, home } = setup([
		{ role: "user", content: "Old question" },
		{ role: "assistant", content: "Old answer" },
	] as HomeMessage[]);
	await expect(home.transcript({ conversationId: THREAD })).resolves.toEqual([
		{ role: "user", content: "Old question" },
		{ role: "assistant", content: "Old answer" },
	]);
	const { text } = await home.turn({ conversationId: THREAD, text: "More" });
	expect(text).toContain(encodeURIComponent(`home:os:${THREAD}`));
	expect(fake.calls.some(([name]) => name === "sendTurn")).toBe(false);
});
