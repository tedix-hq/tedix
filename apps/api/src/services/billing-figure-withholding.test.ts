import { expect, it, vi } from "vite-plus/test";
import {
	FIRST_WITHHOLDING_STATE,
	parseWithholdingState,
	runWithholdingJobStep,
	type WithholdingState,
} from "./billing-figure-withholding";

vi.mock("@tedix/db/queries/billing-figure-withholding", () => ({
	eventStores: () => [{ name: "core" }],
	QUOTING_TABLES: [],
	CHANGED_TABLES: [],
	nextBillingConversation: async (
		_db: unknown,
		after: string,
		only?: string[] | null,
	) => {
		const key = (only ?? ["a chat", "b chat"]).find((key) => key > after);
		return key
			? { key, tediId: "a", conversationId: "chat", since: "", reads: {} }
			: null;
	},
	/** The second chat holds a figure until a pass has gone over it. */
	withholdConversationEvents: async (
		_db: unknown,
		_store: unknown,
		{ key }: { key: string },
		_after: unknown,
		{ countOnly }: { countOnly: boolean },
	) => {
		const matched = Number(unclean.has(key));
		if (!countOnly) unclean.delete(key);
		return { matched, missing: 0, next: null };
	},
	nextFigureRuns: async () => [],
	listWithheldReplies: async () => ({ replies: [], next: null }),
	nextFileRevisions: async () => [],
	compareOriginals: async () => ({
		counts: { "core:trace_bundles:originals": 2 },
		next: null,
	}),
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediById: async () => null,
}));
vi.mock("../rpc/routers/tedis/runtime-admin", () => ({}));
vi.mock("./os-output-revision-body-store", () => ({}));

const unclean = vi.hoisted(() => new Set<string>());

it("goes over a chat with something left once more, and over no other", async () => {
	unclean.add("b chat");
	const visited: string[] = [];
	let state: WithholdingState = FIRST_WITHHOLDING_STATE;
	for (let steps = 0; state.phase !== "finished" && steps < 50; steps++) {
		// The job saves its state as JSON between two steps.
		state = parseWithholdingState(JSON.stringify(state));
		const { phase } = state.phase === "check" ? state.at : state;
		const label = `${state.phase === "check" ? "check " : ""}${phase}`;
		if (visited.at(-1) !== label) visited.push(label);
		state = (
			await runWithholdingJobStep(
				{} as Parameters<typeof runWithholdingJobStep>[0],
				state,
				new Date(),
			)
		).next;
		if (state.phase === "retry")
			expect(state).toMatchObject({
				left: { "core:tedi_runtime_events": 1 },
				found: ["b chat"],
			});
	}
	const check = ["events", "runs", "runtime", "unkept", "originals"].map(
		(phase) => `check ${phase}`,
	);
	expect(visited).toEqual([
		...check,
		"retry",
		"events",
		"runs",
		"runtime",
		"end",
		...check,
	]);
	expect(state.phase).toBe("finished");
});

it("checks everything once more and leaves unresolved matches open", async () => {
	const context = {} as Parameters<typeof runWithholdingJobStep>[0];
	const step = async (state: WithholdingState) =>
		(await runWithholdingJobStep(context, state, new Date())).next;
	const files = {
		phase: "check" as const,
		at: { phase: "files" as const, after: "" },
	};

	// A pass that changes rows ends in a check of the same rows.
	expect(await step({ phase: "end" })).toMatchObject({
		phase: "check",
		at: { phase: "events" },
		left: {},
	});

	const left = {
		"core:tedi_runtime_events": 4,
		"files:os_output_revisions": 1,
	};
	const finish = async (state: WithholdingState) => {
		let next = state;
		while (next.phase === "check") next = await step(next);
		return next;
	};
	expect(await finish({ ...files, left, kept: {}, found: null })).toEqual({
		phase: "retry",
		left,
		found: null,
		kept: { "core:trace_bundles:originals": 2 },
	});
	expect(
		(await finish({ ...files, left: { "files:unreadable": 0 }, kept: {} }))
			.phase,
	).toBe("finished");
});
