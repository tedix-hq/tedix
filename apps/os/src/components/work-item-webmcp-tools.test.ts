import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { buildWorkItemWebMcpTools } from "@/components/work-item-webmcp-tools";
import { buildWorkWebMcpTools } from "@/components/work-webmcp-tools";
import { osApi } from "@/lib/api";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";

vi.mock("@/lib/api", () => ({
	osApi: {
		workItems: {
			list: vi.fn(),
			listEvents: vi.fn(),
			getById: vi.fn(),
			addComment: vi.fn(),
			listEvidence: vi.fn(),
			// Not called by the tools; present so the generated query-key
			// utilities in os-query-options can wrap it for key derivation.
			listReadinessProjection: vi.fn(),
		},
	},
}));

const workItemsApi = osApi.workItems as unknown as {
	addComment: ReturnType<typeof vi.fn>;
	listEvidence: ReturnType<typeof vi.fn>;
};

const ITEM_ID = "6f4d2f66-90f9-4a53-b6a4-a2b1c9d0e1f2";
const DEEP_LINK = `/work/items/${ITEM_ID}`;

function makeDeps() {
	const queryClient = new QueryClient();
	const invalidateQueries = vi
		.spyOn(queryClient, "invalidateQueries")
		.mockResolvedValue(undefined);
	return { queryClient, invalidateQueries };
}

function tools() {
	const { queryClient, invalidateQueries } = makeDeps();
	const built = buildWorkItemWebMcpTools(ITEM_ID, { queryClient });
	const byName = new Map(built.map((tool) => [tool.name, tool]));
	return { byName, invalidateQueries };
}

afterEach(() => {
	vi.clearAllMocks();
});

it("list_work_items sends the default limit when given NaN", async () => {
	const list = vi.mocked(osApi.workItems.list);
	list.mockResolvedValue({
		data: [],
		pagination: { limit: 25, offset: 0, total: 0, hasMore: false },
	});
	const { queryClient } = makeDeps();
	const tool = buildWorkWebMcpTools({ queryClient }).find(
		(tool) => tool.name === "list_work_items",
	)!;

	await tool.execute({ limit: NaN });

	expect(list).toHaveBeenCalledWith({ limit: 25 });
});

describe("buildWorkItemWebMcpTools", () => {
	it("lists the next page of events using the first page's nextSequence", async () => {
		const listEvents = vi.mocked(osApi.workItems.listEvents);
		const events = Array.from({ length: 100 }, (_, index) => ({
			sequence: index + 1,
			id: `event-${index + 1}`,
			orgId: "f71fa307-2799-4be0-8470-55a11ceb4675",
			workItemId: ITEM_ID,
			attemptId: null,
			eventType: "comment_added",
			actorType: "user" as const,
			actorId: "author",
			actorSessionId: null,
			payload: {},
			occurredAt: "2026-12-18T00:00:00.000Z",
		}));
		listEvents
			.mockResolvedValueOnce({ events, nextSequence: 100 })
			.mockResolvedValueOnce({
				events: [{ ...events[0]!, id: "event-101", sequence: 101 }],
				nextSequence: null,
			});
		const tool = tools().byName.get("list_current_work_item_events")!;

		const first = await tool.execute({});
		expect(listEvents).toHaveBeenNthCalledWith(1, { id: ITEM_ID, limit: 100 });
		expect(first.structuredContent?.events).toHaveLength(100);

		const second = await tool.execute({
			afterSequence: first.structuredContent?.nextSequence,
		});
		expect(listEvents).toHaveBeenNthCalledWith(2, {
			id: ITEM_ID,
			limit: 100,
			afterSequence: 100,
		});
		expect(second.structuredContent).toMatchObject({
			events: [{ sequence: 101 }],
			nextSequence: null,
		});
	});

	it.each([-1, 1.5, "100", null])(
		"rejects invalid event cursor %j",
		async (afterSequence) => {
			const tool = tools().byName.get("list_current_work_item_events")!;
			const result = await tool.execute({ afterSequence });
			expect(result.isError).toBe(true);
			expect(osApi.workItems.listEvents).not.toHaveBeenCalled();
		},
	);

	it("flags a truncated evidence page and fetches the remaining rows with its cursor", async () => {
		const newest = { id: "f461a290-9715-4423-8aab-000000000001" };
		const older = { id: "f461a290-9715-4423-8aab-000000000002" };
		const cursor = { at: "2026-12-18T03:00:00Z", id: newest.id };
		workItemsApi.listEvidence
			.mockResolvedValueOnce({ data: [newest], nextCursor: cursor })
			.mockResolvedValueOnce({ data: [older], nextCursor: null });
		const { byName } = tools();
		const tool = byName.get("list_current_work_evidence")!;

		const first = await tool.execute({});
		expect(first.structuredContent).toMatchObject({
			evidence: [newest],
			hasMore: true,
		});

		const second = await tool.execute({
			cursor: first.structuredContent?.["nextCursor"],
		});
		expect(second.structuredContent).toMatchObject({
			evidence: [older],
			nextCursor: null,
			hasMore: false,
		});
		expect(workItemsApi.listEvidence).toHaveBeenNthCalledWith(1, {
			id: ITEM_ID,
			limit: 50,
		});
		expect(workItemsApi.listEvidence).toHaveBeenNthCalledWith(2, {
			id: ITEM_ID,
			limit: 50,
			cursor,
		});
	});

	it.each([true, false])(
		"confirms one comment on the bound item when cacheReconciled is %s",
		async (cacheReconciled) => {
			workItemsApi.addComment.mockResolvedValue({ id: "c9" });
			const { byName, invalidateQueries } = tools();
			if (!cacheReconciled)
				invalidateQueries.mockRejectedValue(new Error("refresh failed"));
			const result = await byName
				.get("comment_current_work_item")!
				.execute({ body: "On it" });
			expect(workItemsApi.addComment).toHaveBeenCalledExactlyOnceWith({
				id: ITEM_ID,
				body: "On it",
			});
			expect(result.isError).not.toBe(true);
			expect(result.structuredContent).toMatchObject({
				commentId: "c9",
				workItemId: ITEM_ID,
				cacheReconciled,
				deepLink: DEEP_LINK,
			});
			expect(invalidateQueries).toHaveBeenCalledWith({
				queryKey: workItemDetailQueryOptions(ITEM_ID).queryKey,
			});
		},
	);
});
