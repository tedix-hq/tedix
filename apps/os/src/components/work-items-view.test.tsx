import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkItemsView } from "./work-items-view";

const readPage = vi.hoisted(() => vi.fn());

vi.mock("@/lib/query-options/work", () => ({
	workItemPagesQueryOptions: () => ({
		queryKey: ["work-pages"],
		queryFn: ({ pageParam }: { pageParam: number }) => readPage(pageParam),
		initialPageParam: 0,
		getNextPageParam: (page: { nextPage?: number }) => page.nextPage,
	}),
	workTriageQueryOptions: () => ({ queryKey: ["work-triage"] }),
}));
vi.mock("./work-items-filters", () => ({
	MoreFilters: () => null,
	TitleSearch: () => null,
	WorkProjectKindFilters: () => null,
}));
vi.mock("./work-operations-shared", () => ({
	useWorkPrincipalNames: () => ({}),
}));
vi.mock("./work-items-table", () => ({
	WorkTable: ({ items }: { items: { title: string }[] }) => (
		<ul>
			{items.map(({ title }) => (
				<li key={title}>{title}</li>
			))}
		</ul>
	),
}));

it("retries only the failed next page and hides Show more while that error is shown", async () => {
	const page = (title: string, nextPage?: number) => ({
		data: [{ title }],
		pagination: { total: 3 },
		nextPage,
	});
	readPage
		.mockResolvedValueOnce(page("First Work Item", 1))
		.mockResolvedValueOnce(page("Second Work Item", 2))
		.mockRejectedValueOnce(new Error("Next page failed"))
		.mockResolvedValueOnce(page("Third Work Item"));
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const button = (label: string) =>
		[...container.querySelectorAll("button")].find(
			(node) => node.textContent?.trim() === label,
		);
	const click = async (label: string) => {
		const control = button(label);
		expect(control).toBeDefined();
		await act(async () => control?.click());
	};
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemsView filters={{}} onFiltersChange={vi.fn()} done />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(button("Show more")).toBeDefined());
		await click("Show more");
		await vi.waitFor(() => {
			expect(container.textContent).toContain("Second Work Item");
			expect(button("Show more")?.disabled).toBe(false);
		});
		await click("Show more");
		await vi.waitFor(() => expect(button("Retry")).toBeDefined());
		expect(button("Show more")).toBeUndefined();
		expect(container.textContent).toContain("Second Work Item");

		await click("Retry");
		await vi.waitFor(() => {
			expect(container.textContent).toContain("Third Work Item");
			expect(button("Retry")).toBeUndefined();
		});
		expect(readPage.mock.calls).toEqual([[0], [1], [2], [2]]);
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
});
