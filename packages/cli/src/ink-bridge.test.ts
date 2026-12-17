import { expect, test } from "bun:test";
import { InkReplBridge } from "./ink-bridge";
import type { ReplState } from "./ink-repl-types";

test("a rejected Escape cancel reports the run and keeps it pending", async () => {
	const homeRunId = "foreground-run-id";
	const bridge = new InkReplBridge({
		getRegistryCount: () => 1,
		getRegistryList: () => [{ homeRunId, label: "Research", startedAt: 1 }],
		waitAll: async () => {},
		dispatch: async () => "dispatched",
		getPanelStates: () => [],
		cancel: async () => {
			throw new Error("cancel unavailable");
		},
	});
	const updates: ReplState[] = [];
	bridge.onUpdate((state) => updates.push(state));

	try {
		await bridge.dispatch("Research");
		await bridge.interruptForeground();

		const lastUpdate = updates.at(-1);
		expect(lastUpdate?.pendingCommits).toEqual([
			expect.objectContaining({
				speaker: "error",
				lines: [expect.stringContaining(`/cancel ${homeRunId}`)],
			}),
		]);
		expect(lastUpdate?.lifecycle).toBe("contacting_home");
	} finally {
		bridge.stop();
	}
});

test("a rejected answer leaves the question open for a retry", async () => {
	const answers: string[] = [];
	const bridge = new InkReplBridge({
		getRegistryCount: () => 0,
		getRegistryList: () => [],
		waitAll: async () => {},
		dispatch: async () => "handled",
		getPanelStates: () => [],
		cancel: async () => {},
		resolveQuestion: async (answer, onAccepted) => {
			answers.push(answer);
			if (answers.length === 1) throw new Error("Connection lost");
			onAccepted();
		},
	});
	const states: ReplState[] = [];
	bridge.onUpdate((state) => states.push(state));
	const prompt = { homeRunId: "run", prompt: "Which date?", options: [] };
	bridge.showQuestion(prompt);

	const sending = bridge.respondQuestion("Monday");
	expect(states.at(-1)?.questionPrompt).toEqual({ ...prompt, resolving: true });
	await bridge.respondQuestion("Duplicate");
	await sending;

	expect(states.at(-1)?.questionPrompt).toEqual({
		...prompt,
		resolving: false,
	});
	const transcript = () => states.flatMap((state) => state.pendingCommits);
	expect(transcript().map((item) => item.speaker)).toEqual(["error"]);

	await bridge.respondQuestion(" Tuesday ");

	expect(states.at(-1)?.questionPrompt).toBeNull();
	expect(answers).toEqual(["Monday", "Tuesday"]);
	expect(
		transcript()
			.slice(1)
			.map(({ speaker, lines }) => ({ speaker, lines })),
	).toEqual([
		{ speaker: "kernel", lines: ["Which date?"] },
		{ speaker: "you", lines: ["Tuesday"] },
	]);
});
