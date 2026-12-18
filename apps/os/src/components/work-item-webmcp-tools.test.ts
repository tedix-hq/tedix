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
		const events = Array.from({ length: 101 }, (_, index) => ({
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
		listEvents.mockImplementation(async ({ afterSequence = 0, limit }) => {
			const page = events
				.filter((event) => event.sequence > afterSequence)
				.slice(0, limit);
			return {
				events: page,
				nextSequence: page.length === limit ? page.at(-1)!.sequence : null,
			};
		});
		const tool = tools().byName.get("list_current_work_item_events")!;
		expect(tool.inputSchema).toMatchObject({
			properties: { afterSequence: { type: "integer", minimum: 0 } },
		});

		const first = await tool.execute({});
		expect(listEvents).toHaveBeenNthCalledWith(1, { id: ITEM_ID, limit: 100 });
		expect(first.structuredContent?.events).toHaveLength(100);
		expect(first.structuredContent?.nextSequence).toBe(100);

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
		const rows = Array.from({ length: 51 }, (_, index) => ({
			id: `f461a290-9715-4423-8aab-${String(index).padStart(12, "0")}`,
		}));
		const cursor = { at: "2026-12-18T03:00:00Z", id: rows[49]!.id };
		workItemsApi.listEvidence
			.mockResolvedValueOnce({ data: rows.slice(0, 50), nextCursor: cursor })
			.mockResolvedValueOnce({ data: rows.slice(50), nextCursor: null });
		const { byName } = tools();
		const tool = byName.get("list_current_work_evidence")!;

		const first = await tool.execute({});
		expect(first.structuredContent).toMatchObject({
			evidence: rows.slice(0, 50),
			nextCursor: cursor,
			hasMore: true,
			deepLink: DEEP_LINK,
		});

		const second = await tool.execute({
			cursor: first.structuredContent?.["nextCursor"],
		});
		expect(second.structuredContent).toMatchObject({
			evidence: rows.slice(50),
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

	it("comment_current_work_item posts to the bound item and invalidates its detail", async () => {
		workItemsApi.addComment.mockResolvedValue({ id: "c9" });
		const { byName, invalidateQueries } = tools();
		const result = await byName
			.get("comment_current_work_item")!
			.execute({ body: "On it" });
		expect(workItemsApi.addComment).toHaveBeenCalledWith({
			id: ITEM_ID,
			body: "On it",
		});
		expect(result.structuredContent).toEqual({
			commentId: "c9",
			workItemId: ITEM_ID,
			cacheReconciled: true,
			deepLink: DEEP_LINK,
		});
		expect(invalidateQueries).toHaveBeenCalledWith({
			queryKey: workItemDetailQueryOptions(ITEM_ID).queryKey,
		});
	});

	it("comment_current_work_item returns the confirmed receipt when detail invalidation fails", async () => {
		workItemsApi.addComment.mockResolvedValue({ id: "c9" });
		const { byName, invalidateQueries } = tools();
		invalidateQueries.mockRejectedValue(new Error("refresh blew up"));
		const result = await byName
			.get("comment_current_work_item")!
			.execute({ body: "On it" });
		expect(workItemsApi.addComment).toHaveBeenCalledTimes(1);
		expect(result.isError).toBeUndefined();
		expect(result.structuredContent).toEqual({
			commentId: "c9",
			workItemId: ITEM_ID,
			cacheReconciled: false,
			note: expect.stringContaining("refresh blew up"),
			deepLink: DEEP_LINK,
		});
	});
});
