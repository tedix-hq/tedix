import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vite-plus/test";
import { buildWorkWebMcpTools } from "@/components/work-webmcp-tools";
import { osApi } from "@/lib/api";

vi.mock("@/lib/api", () => ({
	osApi: { workApprovals: { listInbox: vi.fn() } },
}));

const workItem = {
	id: "6f4d2f66-90f9-4a53-b6a4-a2b1c9d0e1f2",
	title: "Review the work",
};
const pendingApproval = {
	effectiveStatus: "pending",
	canDecide: true,
	proposal: { id: "03273064-7327-413b-a90a-eba38e420340" },
	workItem,
};
const listInbox = vi.mocked(osApi.workApprovals.listInbox);
const tool = buildWorkWebMcpTools({ queryClient: new QueryClient() }).find(
	(tool) => tool.name === "list_pending_approvals",
)!;

it("finds a decidable approval behind more than 50 decided proposals", async () => {
	const decided = Array.from({ length: 51 }, () => ({
		effectiveStatus: "approved",
		canDecide: false,
	}));
	const rows = [...decided, pendingApproval];
	listInbox.mockImplementationOnce(async ({ statuses, limit = 50 }) => {
		const matching = rows.filter(
			(row) =>
				!statuses || statuses.some((status) => status === row.effectiveStatus),
		);
		return {
			data: matching.slice(0, limit),
			nextCursor: null,
			hasMore: matching.length > limit,
		} as Awaited<ReturnType<typeof listInbox>>;
	});

	const result = await tool.execute({});

	expect(result.structuredContent).toMatchObject({
		approvals: [{ proposalId: pendingApproval.proposal.id }],
		nextCursor: null,
		hasMore: false,
	});
});

it("returns and accepts a continuation cursor with the same work item filter", async () => {
	const cursor = {
		at: "2026-12-17T00:00:00.000Z",
		id: pendingApproval.proposal.id,
	};
	listInbox
		.mockResolvedValueOnce({
			data: [],
			nextCursor: cursor,
			hasMore: true,
			observedAt: cursor.at,
		})
		.mockResolvedValueOnce({
			data: [],
			nextCursor: null,
			hasMore: false,
			observedAt: cursor.at,
		});

	const args = { workItemId: workItem.id };
	const result = await tool.execute(args);
	expect(result.structuredContent).toMatchObject({
		nextCursor: cursor,
		hasMore: true,
	});

	const nextPage = await tool.execute({
		...args,
		cursor: result.structuredContent?.["nextCursor"],
	});
	expect(listInbox).toHaveBeenLastCalledWith({
		...args,
		cursor,
		statuses: ["pending"],
		role: "approver",
		limit: 50,
	});
	expect(nextPage.structuredContent).toMatchObject({
		nextCursor: null,
		hasMore: false,
	});
});
