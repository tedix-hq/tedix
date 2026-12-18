import { WorkItemSourceError } from "@tedix/db/queries/work-item-sources";
import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { attachWorkItemSourceProcedure } from "./creation-reads";
import { listCliProjectionProcedure } from "./work-cli-projections";
import { getByIdProcedure } from "./work-item-get";
import { getManyProcedure, listProcedure } from "./work-item-list";

const mocks = vi.hoisted(() => ({
	listPage: vi.fn(),
	getById: vi.fn(),
	getMany: vi.fn(),
	listHolders: vi.fn(),
	listLatest: vi.fn(),
	attachSource: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/work-items/work-item-reads")
	>()),
	getWorkItemById: mocks.getById,
	getWorkItemsByIds: mocks.getMany,
}));
vi.mock("@tedix/db/queries/work-items/work-item-lists", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/work-items/work-item-lists")
	>()),
	listWorkItemsPage: mocks.listPage,
}));
vi.mock("@tedix/db/queries/work-item-sources", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/work-item-sources")>()),
	attachWorkItemSource: mocks.attachSource,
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
		context: { organizationId: "org-acme", env: {} } as BaseContext,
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

	const context = { organizationId: item.orgId, env: {} } as BaseContext;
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

it("reads live holders only for the page's Work Items, so a row outside the newest 200 keeps its activeAttempt", async () => {
	const orgId = "org-acme";
	const liveAttempts = Array.from({ length: 250 }, (_, index) => ({
		workItemId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
		attemptId: `attempt-${index}`,
		executorType: "tedi",
		executorId: `gardener-${index}`,
		agentSession: `session-${index}`,
	}));
	mocks.listHolders.mockImplementation(
		async (
			_db: unknown,
			params: { workItemIds?: string[]; limit?: number },
		) => {
			const scoped = params.workItemIds
				? liveAttempts.filter((attempt) =>
						params.workItemIds?.includes(attempt.workItemId),
					)
				: liveAttempts;
			const holders = new Map();
			for (const attempt of scoped.slice(0, params.limit ?? 200))
				if (!holders.has(attempt.workItemId))
					holders.set(attempt.workItemId, {
						attemptId: attempt.attemptId,
						executorType: attempt.executorType,
						executorId: attempt.executorId,
						agentSession: attempt.agentSession,
					});
			return holders;
		},
	);
	const oldest = liveAttempts[249]!;
	const review = liveAttempts[248]!;
	const row = {
		id: oldest.workItemId,
		orgId,
		workKind: "coding",
		disposition: "accepted",
		riskLevel: "low",
		priority: "normal",
		title: "Oldest live Work",
		projectId: "00000000-0000-4000-8000-000000000999",
		createdAt: "2026-12-01T12:00:00.000Z",
		landedAt: null,
	};
	mocks.listPage.mockResolvedValue({
		data: [row],
		total: 250,
		readiness: new Map(),
	});

	const result = await listCliProjectionProcedure["~orpc"].handler!({
		input: { view: "board", limit: 50, offset: 0 },
		context: { organizationId: orgId, env: {} } as BaseContext,
		path: ["workItems", "listCliProjection"],
		procedure: listCliProjectionProcedure,
		signal: undefined,
		lastEventId: undefined,
	});

	expect(mocks.listHolders.mock.calls[0]?.[1]).toEqual({
		orgId,
		workItemIds: [oldest.workItemId],
	});
	expect(result.data[0]).toMatchObject({
		id: oldest.workItemId,
		activeAttempt: {
			agentSession: "session-249",
			executorId: "gardener-249",
		},
	});

	mocks.listPage.mockResolvedValue({
		data: [{ ...row, projectId: null, reviewWorkItemId: review.workItemId }],
		total: 250,
	});
	mocks.listLatest.mockResolvedValue(new Map());
	const list = await listProcedure["~orpc"].handler!({
		input: { limit: 50, offset: 0 },
		context: { organizationId: orgId, env: {} } as BaseContext,
		path: ["workItems", "list"],
		procedure: listProcedure,
		signal: undefined,
		lastEventId: undefined,
	});

	expect(list.data[0]).toMatchObject({
		id: oldest.workItemId,
		activeAttempt: { attemptId: oldest.attemptId },
		reviewExecutorId: review.executorId,
	});
	expect(mocks.listHolders).toHaveBeenLastCalledWith(undefined, {
		orgId,
		workItemIds: [oldest.workItemId, review.workItemId],
	});
});

it.each([
	["a non-admin member", { userRole: "member" }, "private-reviews"],
	["an admin", { userRole: "admin" }, undefined],
	[
		"the lead tedi",
		{ authType: "tedi", tediId: "review-lead", user: undefined },
		undefined,
	],
])(
	"keeps the private review project out of both Work lists for %s",
	async (_caller, caller, excluded) => {
		mocks.listPage.mockResolvedValue({
			data: [],
			total: 0,
			readiness: new Map(),
		});
		mocks.listHolders.mockResolvedValue(new Map());
		mocks.listLatest.mockResolvedValue(new Map());
		const context = {
			organizationId: "org-acme",
			env: { AGENT_REVIEW_PROJECT_ID: "private-reviews" },
			agentReviewProject: {
				id: "private-reviews",
				project: {
					id: "private-reviews",
					orgId: "org-acme",
					leadTediId: "review-lead",
				},
			},
			authType: "user",
			user: { sub: "member-1" },
			userMembershipKind: "human",
			...caller,
		} as unknown as BaseContext;
		mocks.listPage.mockClear();
		await listProcedure["~orpc"].handler!({
			input: {},
			context,
			path: ["workItems", "list"],
			procedure: listProcedure,
			signal: undefined,
			lastEventId: undefined,
		});
		await listCliProjectionProcedure["~orpc"].handler!({
			input: { view: "board", limit: 50, offset: 0 },
			context,
			path: ["workItems", "listCliProjection"],
			procedure: listCliProjectionProcedure,
			signal: undefined,
			lastEventId: undefined,
		});
		expect(
			mocks.listPage.mock.calls.map(([, options]) => options.excludeProjectId),
		).toEqual([excluded, excluded]);
	},
);

it("maps attach_work_item_source owner errors to BAD_REQUEST or one NOT_FOUND message that hides which org owns the id", async () => {
	const attach = (input: Record<string, unknown>) =>
		attachWorkItemSourceProcedure["~orpc"].handler!({
			input: { provider: "notion", externalId: "page-1", ...input } as never,
			context: { organizationId: "org-acme", db: {} } as BaseContext,
			path: ["workItems", "attachSource"],
			procedure: attachWorkItemSourceProcedure,
			signal: undefined,
			lastEventId: undefined,
		});
	const id = "00000000-0000-4000-8000-000000000003";
	const failures = {
		no_owner: "A source must attach to a project, a work item, or both.",
		owner_not_found: `Work item ${id} does not exist.`,
		owner_wrong_org: `Work item ${id} belongs to another org.`,
	} as const;
	const rejections = new Map<string, unknown>();
	for (const [reason, message] of Object.entries(failures)) {
		mocks.attachSource.mockRejectedValueOnce(
			new WorkItemSourceError(message, reason as keyof typeof failures),
		);
		rejections.set(reason, await attach({ workItemId: id }).catch((e) => e));
	}

	expect(rejections.get("no_owner")).toMatchObject({ code: "BAD_REQUEST" });
	const notFound = ["owner_not_found", "owner_wrong_org"].map(
		(reason) => rejections.get(reason) as { code: string; message: string },
	);
	expect(notFound.map((error) => error.code)).toEqual([
		"NOT_FOUND",
		"NOT_FOUND",
	]);
	expect(notFound[0]?.message).toBe(
		"Project or Work Item not found in this organization; check the id",
	);
	expect(notFound[1]?.message).toBe(notFound[0]?.message);
});
