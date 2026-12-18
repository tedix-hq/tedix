import { expect, it, vi } from "vite-plus/test";
import { coreDb } from "@tedix/db/core-store/scope";
import { runAgentDecisionMorningReview } from "../services/agent-decision-morning-review";
import { labelDecisionOutcomes } from "../services/decision-instrumentation";
import { runDecisionOutcomeLabeller } from "./decision-outcome-labeller";

vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: vi.fn(() => ({})),
}));
vi.mock("../services/decision-instrumentation", () => ({
	labelDecisionOutcomes: vi.fn(),
}));
vi.mock("../services/personal-agent-outbound", () => ({
	reconcilePersonalAgentOutcomes: vi.fn().mockResolvedValue({ recorded: 2 }),
}));
vi.mock("../services/decision-graph-backfill", () => ({
	runScheduledDecisionGraphBackfill: vi
		.fn()
		.mockResolvedValue({ backfillScanned: 3, backfillEdges: 1 }),
}));
vi.mock("../services/agent-decision-morning-review", () => ({
	runAgentDecisionMorningReview: vi
		.fn()
		.mockResolvedValue({ agentDecisionReviews: 1 }),
}));

it("runs morning review after outcome labelling fails and rejects with partial counts", async () => {
	const error = new Error("Outcome labelling failed");
	vi.mocked(labelDecisionOutcomes).mockRejectedValueOnce(error);
	const now = new Date("2026-12-17T09:01:00Z");
	const run = runDecisionOutcomeLabeller({} as CloudflareEnv, now.getTime());

	await expect(run).rejects.toThrow();
	expect(runAgentDecisionMorningReview).toHaveBeenCalledExactlyOnceWith(
		vi.mocked(coreDb).mock.results[0]?.value,
		now,
	);
	await expect(run).rejects.toMatchObject({
		name: "AggregateError",
		errors: [error],
		counts: {
			personalAgentOutcomes: 2,
			backfillScanned: 3,
			backfillEdges: 1,
			agentDecisionReviews: 1,
		},
	});
});
