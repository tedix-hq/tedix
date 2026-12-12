import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { listProcedure } from "./creation-reads";

const mocks = vi.hoisted(() => ({
	listPage: vi.fn(),
	listHolders: vi.fn(),
	listLatest: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/work-items/work-item-reads")
	>()),
	listWorkItemsPage: mocks.listPage,
}));
vi.mock("@tedix/db/queries/work-items/attempt-reads", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/work-items/attempt-reads")
	>()),
	listLiveWorkAttemptHolders: mocks.listHolders,
	listLatestWorkAttemptSummaries: mocks.listLatest,
}));

it("returns the first Attempt start on the Work row only in the raw list output", async () => {
	const firstAttemptStartedAt = "2026-12-01T12:00:00.000Z";
	const latestAttempt = {
		attemptId: "latest-attempt",
		runtimeState: "running",
		outcome: null,
		finishedAt: null,
		workItemVersion: 2,
	};
	mocks.listPage.mockResolvedValue({
		data: [{ id: "with-attempt" }, { id: "without-attempt" }],
		total: 2,
	});
	mocks.listHolders.mockResolvedValue(new Map());
	mocks.listLatest.mockResolvedValue(
		new Map([["with-attempt", { ...latestAttempt, firstAttemptStartedAt }]]),
	);

	// Use the raw handler: oRPC strips unknown fields that MCP rejects.
	const result = await listProcedure["~orpc"].handler!({
		input: { openOrFinishedSince: "2026-12-01T00:00:00.000Z" },
		context: { organizationId: "org-acme" } as BaseContext,
		path: ["workItems", "list"],
		procedure: listProcedure,
		signal: undefined,
		lastEventId: undefined,
	});

	expect(result.data).toMatchObject([
		{ firstAttemptStartedAt, latestAttempt },
		{ firstAttemptStartedAt: null, latestAttempt: null },
	]);
	expect(result.data[0]?.latestAttempt).toEqual(latestAttempt);
});
