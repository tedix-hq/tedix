import { WorkItemSourceError } from "@tedix/db/queries/work-item-sources/types";
import { beforeEach, expect, it, vi } from "vite-plus/test";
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
vi.mock("@tedix/db/queries/work-item-sources/attach", () => ({
	attachWorkItemSource: mocks.attachSource,
}));
vi.mock("@tedix/db/queries/work-item-sources/reads", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/work-item-sources/reads")
	>()),
	listTaskFiles: async () => ({ taskFiles: [], taskFilesNextOffset: null }),
}));
vi.mock("@tedix/db/queries/work-items/attempt-reads", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/work-items/attempt-reads")
	>()),
	listLiveWorkAttemptHolders: mocks.listHolders,
	listLatestWorkAttemptSummaries: mocks.listLatest,
}));

const orgId = "org-acme";
const workItemId = "00000000-0000-4000-8000-000000000001";
const request = {
	context: { organizationId: orgId, env: {} } as BaseContext,
	signal: undefined,
	lastEventId: undefined,
};
const boardInput = { view: "board", limit: 50, offset: 0 } as const;

beforeEach(() => {
	vi.clearAllMocks();
	mocks.listHolders.mockResolvedValue(new Map());
	mocks.listLatest.mockResolvedValue(new Map());
});

it("returns the first Attempt start on the Work row, outside the latest Attempt summary", async () => {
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
	mocks.listLatest.mockResolvedValue(
		new Map([["with-attempt", { ...latestAttempt, firstAttemptStartedAt }]]),
	);

	// Use the raw handler: oRPC strips unknown fields that MCP rejects.
	const result = await listProcedure["~orpc"].handler!({
		...request,
		input: { openOrFinishedSince: "2026-12-01T00:00:00.000Z" },
		path: ["workItems", "list"],
		procedure: listProcedure,
	});

	expect(result.data).toEqual([
		expect.objectContaining({ firstAttemptStartedAt, latestAttempt }),
		expect.objectContaining({
			firstAttemptStartedAt: null,
			latestAttempt: null,
		}),
	]);
});

it("keeps the run blocker visible without publishing internal request IDs", async () => {
	const blocker = {
		kind: "person",
		version: 3,
		detail: "Waiting for the steward",
	};
	const item = {
		id: workItemId,
		orgId,
		metadata: {
			runnerCapabilities: ["workspace:read"],
			runBlock: {
				...blocker,
				interactionId: "private-request",
				expiryRetryOf: "private-original-request",
				expiryClosedBy: "private-follow-up-request",
			},
		},
	};
	mocks.listPage.mockResolvedValue({ data: [item], total: 1 });
	mocks.getById.mockResolvedValue(item);
	mocks.getMany.mockResolvedValue([item]);

	const list = await listProcedure["~orpc"].handler!({
		...request,
		input: { dispatchReadyOnly: true },
		path: ["workItems", "list"],
		procedure: listProcedure,
	});
	const bulk = await getManyProcedure["~orpc"].handler!({
		...request,
		input: { ids: [workItemId] },
		path: ["workItems", "getMany"],
		procedure: getManyProcedure,
	});
	const detail = await getByIdProcedure["~orpc"].handler!({
		...request,
		input: { id: workItemId, view: "item" },
		path: ["workItems", "getById"],
		procedure: getByIdProcedure,
	});

	for (const projected of [list.data[0], bulk.items[0], detail.workItem])
		expect(projected?.metadata).toEqual({
			runnerCapabilities: ["workspace:read"],
			runBlock: {
				...blocker,
				expiryRetried: true,
				closedAfterRequestExpiry: true,
			},
		});
});

it("scopes live-holder reads to the page and includes its linked review in the Work list", async () => {
	const reviewId = "00000000-0000-4000-8000-000000000002";
	const holder = {
		attemptId: "work-attempt",
		executorType: "tedi",
		executorId: "gardener",
		agentSession: "work-session",
	};
	const row = {
		id: workItemId,
		orgId,
		workKind: "coding",
		disposition: "accepted",
		riskLevel: "low",
		priority: "normal",
		title: "Work under review",
		projectId: null,
		reviewWorkItemId: reviewId,
		createdAt: "2026-12-01T12:00:00.000Z",
		landedAt: null,
	};
	mocks.listPage.mockResolvedValue({
		data: [row],
		total: 1,
		readiness: new Map(),
	});
	const holders = new Map([
		[workItemId, holder],
		[reviewId, { ...holder, executorId: "reviewer" }],
	]);
	// An org-wide read can miss older holders when it hits the row cap,
	// so only the requested Work Items resolve here.
	mocks.listHolders.mockImplementation(
		async (_db, scope: { orgId: string; workItemIds?: string[] }) =>
			new Map(
				[...holders].filter(
					([id]) => scope.orgId === orgId && scope.workItemIds?.includes(id),
				),
			),
	);

	const board = await listCliProjectionProcedure["~orpc"].handler!({
		...request,
		input: boardInput,
		path: ["workItems", "listCliProjection"],
		procedure: listCliProjectionProcedure,
	});
	const list = await listProcedure["~orpc"].handler!({
		...request,
		input: {},
		path: ["workItems", "list"],
		procedure: listProcedure,
	});

	expect(board.data[0]).toMatchObject({
		activeAttempt: { agentSession: "work-session", executorId: "gardener" },
	});
	expect(list.data[0]).toMatchObject({
		activeAttempt: { attemptId: "work-attempt" },
		reviewExecutorId: "reviewer",
	});
});

it("scopes both Work lists to the member's organization and excludes private reviews", async () => {
	const privateProjectId = "private-reviews";
	const context = {
		...request.context,
		env: { AGENT_REVIEW_PROJECT_ID: privateProjectId },
		agentReviewProject: {
			id: privateProjectId,
			project: { id: privateProjectId, orgId, leadTediId: "review-lead" },
		},
		authType: "user",
		user: { sub: "member-1" },
		userMembershipKind: "human",
		userRole: "member",
	} as BaseContext;
	mocks.listPage.mockResolvedValue({
		data: [],
		total: 0,
		readiness: new Map(),
	});

	await listProcedure["~orpc"].handler!({
		...request,
		context,
		input: {},
		path: ["workItems", "list"],
		procedure: listProcedure,
	});
	await listCliProjectionProcedure["~orpc"].handler!({
		...request,
		context,
		input: boardInput,
		path: ["workItems", "listCliProjection"],
		procedure: listCliProjectionProcedure,
	});

	const scope = { orgId, excludeProjectId: privateProjectId };
	expect(mocks.listPage.mock.calls.map(([, options]) => options)).toMatchObject(
		[scope, scope],
	);
});

it("does not reveal whether a source owner exists in another organization", async () => {
	const attach = () =>
		attachWorkItemSourceProcedure["~orpc"].handler!({
			...request,
			context: { ...request.context, db: {} } as BaseContext,
			input: { provider: "notion", externalId: "page-1", workItemId },
			path: ["workItems", "attachSource"],
			procedure: attachWorkItemSourceProcedure,
		});
	mocks.attachSource
		.mockRejectedValueOnce(
			new WorkItemSourceError("does not exist", "owner_not_found"),
		)
		.mockRejectedValueOnce(
			new WorkItemSourceError("belongs to another org", "owner_wrong_org"),
		);

	const missing = await Promise.resolve(attach()).catch((error) => error);
	const foreign = await Promise.resolve(attach()).catch((error) => error);

	expect(foreign).toMatchObject({ code: "NOT_FOUND" });
	expect([foreign.code, foreign.message]).toEqual([
		missing.code,
		missing.message,
	]);
});
