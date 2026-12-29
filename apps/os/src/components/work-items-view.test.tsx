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
	workItemListQueryOptions: () => ({
		queryKey: ["proposed-count"],
		queryFn: () => ({ pagination: { total: 0 } }),
	}),
}));
vi.mock("./work-items-filters", async (importOriginal) => ({
	...(await importOriginal<typeof import("./work-items-filters")>()),
	MoreFilters: () => null,
	TitleSearch: () => null,
	WorkProjectKindFilters: () => null,
}));
vi.mock("./work-operations-hooks", () => ({
	useWorkPrincipalDirectory: () => ({
		names: new Map(),
		members: {},
		tedis: {},
	}),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({}),
}));
it.each([false, true])(
	"moves through the list with the keyboard (done: %s), not while typing",
	async (done) => {
		const item = (id: string) => ({
			id,
			title: `Task ${id}`,
			disposition: done ? "completed" : "accepted",
			priority: "normal",
			workKind: "coding",
			executorId: null,
			accountableOwnerId: null,
			createdAt: "2026-12-18T00:00:00Z",
			updatedAt: "2026-12-18T00:00:00Z",
			version: 1,
		});
		readPage.mockReset().mockResolvedValue({
			data: [item("one"), item("two")],
			pagination: { total: 2 },
		});
		const container = document.body.appendChild(document.createElement("div"));
		const field = document.body.appendChild(document.createElement("input"));
		const root = createRoot(container);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const press = (key: string, target: EventTarget = document.body) =>
			act(async () => {
				target.dispatchEvent(
					new KeyboardEvent("keydown", { key, bubbles: true, composed: true }),
				);
			});
		const active = () =>
			[...container.querySelectorAll("tr[data-active]")].map((row) =>
				row.querySelector("a")?.getAttribute("href"),
			);
		const sheet = () =>
			document.body.textContent?.includes("Keyboard shortcuts");
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<WorkItemsView filters={{}} onFiltersChange={vi.fn()} done={done} />
					</QueryClientProvider>,
				);
			});
			await vi.waitFor(() =>
				expect(container.textContent).toContain("Task two"),
			);
			await press("j", field);
			await press("?", field);
			expect(active()).toEqual([]);
			expect(sheet()).toBe(false);

			await press("j");
			expect(active()).toEqual(["/work/items/one"]);
			await press("ArrowDown");
			expect(active()).toEqual(["/work/items/two"]);
			await press("k");
			expect(active()).toEqual(["/work/items/one"]);
			const opened: (string | null)[] = [];
			const onClick = (event: Event) => {
				event.preventDefault();
				opened.push((event.target as Element).getAttribute("href"));
			};
			document.addEventListener("click", onClick, true);
			await press("Enter");
			document.removeEventListener("click", onClick, true);
			expect(opened).toEqual(["/work/items/one"]);
			await press("?");
			expect(sheet()).toBe(true);
		} finally {
			await act(async () => root.unmount());
			client.clear();
			container.remove();
			field.remove();
		}
	},
);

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
		await vi.waitFor(() => expect(button("Try again")).toBeDefined());
		expect(button("Show more")).toBeUndefined();
		expect(container.textContent).toContain("Second Work Item");

		await click("Try again");
		await vi.waitFor(() => {
			expect(container.textContent).toContain("Third Work Item");
			expect(button("Try again")).toBeUndefined();
		});
		expect(readPage.mock.calls).toEqual([[0], [1], [2], [2]]);
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
});
