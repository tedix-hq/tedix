import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type Cursor = { at: string; id: string };
type InboxInput = { cursor?: Cursor; decisionKind?: string };

const listInbox = vi.fn(async (input: InboxInput) => {
	if (input.decisionKind) return { data: [], hasMore: false };
	// An inbox far larger than the cap: every page has a next cursor.
	const page = input.cursor ? Number(input.cursor.id) + 1 : 0;
	return {
		data: [],
		nextCursor: { at: "2026-12-01T00:00:00.000Z", id: String(page) },
	};
});

vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		learningFeedback: {
			model: {
				queryOptions: () => ({
					queryKey: ["learning"],
					queryFn: async () => null,
				}),
			},
		},
		workInteractions: {
			listInbox: {
				queryOptions: ({ input }: { input: InboxInput }) => ({
					queryKey: ["inbox", input],
					queryFn: () => listInbox(input),
				}),
				infiniteOptions: ({
					input,
					...rest
				}: {
					input: (cursor: Cursor | undefined) => InboxInput;
				}) => ({
					...rest,
					queryKey: ["inbox", "earlier"],
					queryFn: ({ pageParam }: { pageParam: Cursor | undefined }) =>
						listInbox(input(pageParam)),
				}),
			},
		},
	},
}));
vi.mock("@/lib/query-options/work-operations", () => ({
	firstDecisionPageOptions: () => ({
		queryKey: ["inbox", "first"],
		queryFn: () => listInbox({}),
	}),
	decisionWorkApprovalsOptions: () => ({
		queryKey: ["work-approvals"],
		queryFn: async () => ({ data: [], hasMore: false }),
	}),
}));
vi.mock("@/lib/query-options/approvals", () => ({
	pendingApprovalsQueryOptions: () => ({
		queryKey: ["approvals"],
		queryFn: async () => ({ data: [], pagination: { hasMore: false } }),
	}),
}));
vi.mock("@/lib/use-card-schedule", () => ({
	useCardSchedule: () => ({ now: new Date(0), timeZone: "UTC" }),
}));
vi.mock("@/lib/use-factory-card-count", () => ({
	useFactoryCardCount: () => ({
		pending: false,
		failed: false,
		more: false,
		cards: [],
		waiting: [],
		count: 0,
		refetch: async () => {},
	}),
}));
vi.mock("@/lib/use-deck-routing-audit", () => ({
	useDeckRoutingAudit: () => {},
}));
vi.mock("@/lib/decision-source-refresh", () => ({
	subscribeDecisionSourceRefresh: () => () => {},
}));

const { useDecisionInbox } = await import("./use-decision-inbox");

const earlierReads = () =>
	listInbox.mock.calls.filter(([input]) => input.cursor).length;

it("reads at most four earlier pages of a large inbox, on mount and on refresh", async () => {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const result = {
		current: null as ReturnType<typeof useDecisionInbox> | null,
	};
	function Harness() {
		result.current = useDecisionInbox({ limit: 5 } as never, "all", 3_600_000);
		return null;
	}
	const root = createRoot(document.createElement("div"));
	act(() =>
		root.render(
			createElement(QueryClientProvider, { client }, createElement(Harness)),
		),
	);
	const settle = () =>
		act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 200));
		});
	await settle();
	expect(earlierReads()).toBe(4);
	expect(result.current?.queuePending).toBe(false);
	expect(result.current?.more).toBe(true);

	listInbox.mockClear();
	await act(async () => {
		await result.current?.refetch();
	});
	await settle();
	expect(earlierReads()).toBe(4);
	act(() => root.unmount());
});
