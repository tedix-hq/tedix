import { expect, it, vi } from "vite-plus/test";
import {
	FIRST_WITHHOLDING_STATE,
	runWithholdingJobStep,
} from "./billing-figure-withholding";

vi.mock("@tedix/db/queries/billing-figure-withholding", () => ({
	eventStores: () => [],
	QUOTING_TABLES: [],
	nextFileRevisions: async () => [],
}));
vi.mock("../rpc/routers/tedis/runtime-admin", () => ({}));
vi.mock("./os-output-revision-body-store", () => ({}));

it("rechecks the event and file phases and leaves unresolved matches open", async () => {
	const now = new Date();
	const context = {} as Parameters<typeof runWithholdingJobStep>[0];

	const start = await runWithholdingJobStep(context, { phase: "end" }, now);
	expect(FIRST_WITHHOLDING_STATE.phase).toBe("events");
	expect(start.next).toEqual({
		phase: "check",
		at: FIRST_WITHHOLDING_STATE,
		left: {},
	});

	const left = {
		"core:tedi_runtime_events": 4,
		"files:os_output_revisions": 1,
	};
	const quotes = await runWithholdingJobStep(
		context,
		{
			phase: "check",
			at: { phase: "quotes", table: 0, after: "" },
			left,
		},
		now,
	);
	expect(quotes.next).toEqual({
		phase: "check",
		at: { phase: "files", after: "" },
		left,
	});
	expect((await runWithholdingJobStep(context, quotes.next, now)).next).toEqual(
		{
			phase: "retry",
			left,
		},
	);

	const files = await runWithholdingJobStep(
		context,
		{
			phase: "check",
			at: { phase: "files", after: "" },
			left: { "files:os_output_revisions": 0 },
		},
		now,
	);
	expect(files.next.phase).toBe("finished");
});
