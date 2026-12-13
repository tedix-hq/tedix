import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import {
	getByIdProcedure,
	getManyProcedure,
	listProcedure,
} from "./creation-reads";

const mocks = vi.hoisted(() => ({
	listPage: vi.fn(),
	getById: vi.fn(),
	getMany: vi.fn(),
	listHolders: vi.fn(),
	listLatest: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/work-items/work-item-reads")
	>()),
	listWorkItemsPage: mocks.listPage,
	getWorkItemById: mocks.getById,
	getWorkItemsByIds: mocks.getMany,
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

it("keeps the run blocker visible without publishing its internal request id", async () => {
	const id = "00000000-0000-4000-8000-000000000001";
	const interactionId = "00000000-0000-4000-8000-000000000002";
	const blocker = {
		kind: "person",
		version: 3,
		detail: "Waiting for the steward",
	};
	const item = {
		id,
		orgId: "org-acme",
		metadata: {
			runnerCapabilities: ["workspace:read"],
			runBlock: { ...blocker, interactionId },
		},
	};
	mocks.listPage.mockResolvedValue({ data: [item], total: 1 });
	mocks.getById.mockResolvedValue(item);
	mocks.getMany.mockResolvedValue([item]);
	mocks.listHolders.mockResolvedValue(new Map());
	mocks.listLatest.mockResolvedValue(new Map());

	const context = { organizationId: item.orgId } as BaseContext;
	const options = { context, signal: undefined, lastEventId: undefined };
	const list = await listProcedure["~orpc"].handler!({
		...options,
		input: { dispatchReadyOnly: true },
		path: ["workItems", "list"],
		procedure: listProcedure,
	});
	const bulk = await getManyProcedure["~orpc"].handler!({
		...options,
		input: { ids: [id] },
		path: ["workItems", "getMany"],
		procedure: getManyProcedure,
	});
	const detail = await getByIdProcedure["~orpc"].handler!({
		...options,
		input: { id, view: "item" },
		path: ["workItems", "getById"],
		procedure: getByIdProcedure,
	});

	for (const projected of [list.data[0], bulk.items[0], detail.workItem])
		expect(projected?.metadata).toEqual({
			runnerCapabilities: ["workspace:read"],
			runBlock: blocker,
		});
	expect(item.metadata.runBlock.interactionId).toBe(interactionId);
});
