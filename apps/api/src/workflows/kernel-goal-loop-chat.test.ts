import type { WorkflowStep } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { goalChatTurn } from "./kernel-goal-loop-chat";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const step = {
	do: (_name: string, _config: unknown, run: () => unknown) => run(),
	sleep: async () => {},
} as unknown as WorkflowStep;

const saved = (status: string, usage: object | null) => ({
	status,
	text: status === "finished" ? "Done." : null,
	usage,
});

it("waits for a busy chat, then reports the reply with its price", async () => {
	const runPersonChatTurn = vi
		.fn()
		.mockResolvedValueOnce({ status: "busy" })
		.mockResolvedValueOnce({ status: "started" });
	const readTurn = vi
		.fn()
		.mockResolvedValueOnce(saved("running", null))
		.mockResolvedValueOnce(saved("finished", { costUsd: 0.02 }))
		.mockResolvedValueOnce(saved("finished", { inputTokens: 5 }));
	const turn = goalChatTurn(
		step,
		{
			WORKSPACE_RUNTIME: { runPersonChatTurn, readTurn },
		} as unknown as CloudflareEnv,
		{
			organizationId: "org",
			conversationId: `ws:${WORKSPACE}:chat`,
			instanceId: "goal-1",
		},
	);
	expect(await turn(1, "Work on it.")).toMatchObject({
		runId: "goal:goal-1:1",
		status: "completed",
		costUsd: 0.02,
		pricing: { costCompleteness: "complete" },
		answer: "Done.",
	});
	runPersonChatTurn.mockResolvedValueOnce({ status: "started" });
	// A reply without a price must stop the goal, not count as free.
	expect(await turn(2, "Work on it.")).toMatchObject({
		costUsd: null,
		pricing: { costCompleteness: "unknown" },
	});
	runPersonChatTurn.mockResolvedValueOnce({ status: "gone" });
	await expect(turn(3, "Work on it.")).rejects.toThrow("chat was deleted");
});
