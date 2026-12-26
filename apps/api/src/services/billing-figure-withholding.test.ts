import { expect, it, vi } from "vite-plus/test";
import {
	FIRST_WITHHOLDING_STATE,
	runWithholdingJobStep,
	type WithholdingState,
} from "./billing-figure-withholding";

vi.mock("@tedix/db/queries/billing-figure-withholding", () => ({
	eventStores: () => [],
	QUOTING_TABLES: [],
	CHANGED_TABLES: [],
	nextBillingConversation: async () => null,
	nextFileRevisions: async () => [],
	compareOriginals: async () => ({
		counts: { "core:trace_bundles:originals": 2 },
		next: null,
	}),
}));
vi.mock("../rpc/routers/tedis/runtime-admin", () => ({}));
vi.mock("./os-output-revision-body-store", () => ({}));

it("checks everything once more and leaves unresolved matches open", async () => {
	const context = {} as Parameters<typeof runWithholdingJobStep>[0];
	const step = async (state: WithholdingState) =>
		(await runWithholdingJobStep(context, state, new Date())).next;
	const files = {
		phase: "check" as const,
		at: { phase: "files" as const, after: "" },
	};

	// A pass that changes rows ends in a check of the same rows.
	expect(FIRST_WITHHOLDING_STATE.phase).toBe("find");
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
	expect(await finish({ ...files, left, kept: {} })).toEqual({
		phase: "retry",
		left,
		kept: { "core:trace_bundles:originals": 2 },
	});
	expect(
		(await finish({ ...files, left: { "files:unreadable": 0 }, kept: {} }))
			.phase,
	).toBe("finished");
});
