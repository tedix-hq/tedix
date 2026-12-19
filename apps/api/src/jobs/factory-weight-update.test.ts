import {
	CARD_REVIEW_ENTRY,
	FactoryWeightProposalSchema,
} from "@tedix/api-contract/schemas/os-card-review";
import type { DbClient } from "@tedix/db/client";
import { saveFactoryWeightProposals } from "@tedix/db/queries/factory-weights";
import { listFactoryVerdictEvents } from "@tedix/db/queries/learning-interactions";
import { listCardSourceApps } from "@tedix/db/queries/os-workspaces/work-apps";
import { expect, it, vi } from "vite-plus/test";
import { updateFactoryWeights } from "./factory-weight-update";

vi.mock("@tedix/db/queries/factory-weights", () => ({
	listFactoryWeightProposals: vi.fn().mockResolvedValue([]),
	saveFactoryWeightProposals: vi.fn(),
}));
vi.mock("@tedix/db/queries/learning-interactions", () => ({
	listFactoryVerdictEvents: vi.fn(),
}));
vi.mock("@tedix/db/queries/os-workspaces/work-apps", () => ({
	listCardSourceApps: vi.fn(),
}));
vi.mock("../services/workspace-output-revisions", () => ({
	getActiveSheetByTitle: vi.fn().mockResolvedValue({
		revision: { content: "{" },
	}),
	createOsOutputRevision: vi.fn(),
}));

it("saves other factory proposals when a rules sheet contains invalid JSON", async () => {
	const db = {} as DbClient;
	const now = new Date("2026-01-08T07:17:00Z");
	const source = {
		workspaceId: "303bf2ca-4bf8-4e31-b054-a71146544b2a",
		cardSheetPrefix: "Cards",
		doIt: "approve",
		columns: {
			source: "Source",
			why: "Why",
			useful: "Useful",
			reason: "Reason",
			done: "Done",
		},
	};
	vi.mocked(listCardSourceApps).mockResolvedValue([
		{
			gadget: { id: "app", organizationId: "org" },
			revision: {
				revision: 1,
				manifest: JSON.stringify({
					entry: CARD_REVIEW_ENTRY,
					config: {
						version: 1,
						sources: [
							{
								...source,
								label: "Inbox",
								rules: {
									sheetTitle: "Rules",
									idColumn: "ID",
									textColumn: "Text",
									statusColumn: "Status",
								},
								scoring: {
									weightUpdate: {
										mode: "enforce",
										cadence: "weekly",
										minSamples: 2,
									},
								},
							},
							{
								...source,
								label: "Calendar",
								scoring: {
									weightUpdate: {
										mode: "shadow",
										cadence: "weekly",
										minSamples: 2,
									},
								},
							},
						],
					},
				}),
			},
		},
	]);
	vi.mocked(listFactoryVerdictEvents).mockImplementation(
		async (_db, { classPrefix }) =>
			["useful", "not_useful"].map((decisionChoice, index) => ({
				id: `verdict-${index}`,
				actorId: "reviewer",
				actorType: "user",
				targetId: null,
				occurredAt: "2026-01-07T10:00:00Z",
				metadata: {
					decisionChoice,
					decisionClass: `${classPrefix}follow-up`,
					features: { freshness: 1 - index },
				},
			})),
	);

	const counts = await updateFactoryWeights(db, now);

	expect(counts).toMatchObject({ failed: 0, shadow: 2 });
	const saved = vi.mocked(saveFactoryWeightProposals).mock.calls;
	expect(saved).toHaveLength(1);
	expect(saved[0]?.[1]).toBe("org");
	expect(FactoryWeightProposalSchema.array().parse(saved[0]?.[2])).toEqual([
		expect.objectContaining({
			sourceLabel: "Inbox",
			status: "shadow",
			ruleId: null,
		}),
		expect.objectContaining({ sourceLabel: "Calendar", status: "shadow" }),
	]);
});
