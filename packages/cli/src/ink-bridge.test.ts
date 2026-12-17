import { expect, spyOn, test } from "bun:test";
import { TedixHomeClient } from "./home-client";
import { InFlightRegistry } from "./inflight";
import { InkReplBridge } from "./ink-bridge";
import type { ReplState } from "./ink-repl-types";
import { backgroundSettleInk } from "./interactive-ink-settle";
import { LiveActivityPanel } from "./live-panel";
import { parseOptions } from "./options";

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

test("a background question stays in the transcript if its prompt fails to open", async () => {
	const homeRunId = "question-run";
	const question = "Which date?";
	const url = "https://example.com/mcp";
	const client = new TedixHomeClient({ headers: {}, url });
	const now = new Date().toISOString();
	spyOn(client, "getTask").mockResolvedValue({
		taskId: homeRunId,
		status: "completed",
		createdAt: now,
		lastUpdatedAt: now,
		ttlMs: null,
	});
	spyOn(client, "readHomeRun").mockResolvedValue({
		run: {
			id: homeRunId,
			status: "completed",
			metadata: {
				kernelRoute: { routeKind: "ask_human", clarifyingQuestion: question },
			},
		},
	});
	spyOn(client, "readHomeRunEvents").mockResolvedValue({
		events: [],
		nextOffset: "0",
		upToDate: true,
		closed: true,
	});
	const { options } = parseOptions(["--url", url]);
	const registry = new InFlightRegistry();
	registry.add({
		homeRunId,
		label: "Pick a date",
		conversationId: options.conversationId,
	});
	const panel = new LiveActivityPanel({ isTty: false });
	const bridge = new InkReplBridge({
		getRegistryCount: () => registry.count,
		getRegistryList: () => registry.list(),
		waitAll: () => registry.waitAll(),
		dispatch: async () => "dispatched",
		getPanelStates: () => [],
		cancel: async () => {},
	});
	const states: ReplState[] = [];
	bridge.onUpdate((state) => states.push(state));

	try {
		bridge.markDispatchInflight();
		await backgroundSettleInk({
			client,
			homeRunId,
			initialSummary: { homeRunId, assistantText: "", status: "running" },
			options,
			color: { enabled: false },
			registry,
			panel,
			bridge,
			signal: new AbortController().signal,
			onPendingQuestion: async () => {
				throw new Error("prompt unavailable");
			},
		});

		const transcript = states.flatMap((state) =>
			state.pendingCommits.map(({ speaker, lines }) => ({ speaker, lines })),
		);
		expect(transcript).toEqual([
			{ speaker: "kernel", lines: [question] },
			{
				speaker: "error",
				lines: [
					"[tedix] Could not open the question prompt: prompt unavailable",
				],
			},
		]);
		expect(states.at(-1)?.lifecycle).toBe("idle");
	} finally {
		bridge.stop();
	}
});
