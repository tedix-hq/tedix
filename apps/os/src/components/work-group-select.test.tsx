import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkGroupSelect } from "./work-group-select";

const readPage = vi.hoisted(() => vi.fn());

vi.mock("@/lib/query-options/work", () => ({
	goalEpicListQueryOptions: () => ({
		queryKey: ["work-groups"],
		queryFn: ({ pageParam }: { pageParam: number }) => readPage(pageParam),
		initialPageParam: 0,
		getNextPageParam: (page: { nextPage?: number }) => page.nextPage,
	}),
}));

it("shows loading and retries the failed group page without changing the filter", async () => {
	const pending = Promise.withResolvers<never>();
	readPage
		.mockReturnValueOnce(pending.promise)
		.mockResolvedValueOnce({
			data: [{ id: "one", title: "First group" }],
			nextPage: 1,
		})
		.mockRejectedValueOnce(new Error("Next page failed"))
		.mockResolvedValueOnce({ data: [{ id: "two", title: "Second group" }] });

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const onChange = vi.fn();
	const trigger = () => container.querySelector<HTMLButtonElement>("button");
	const option = (label: string) =>
		[...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
			(node) => node.textContent?.trim() === label,
		);
	const choose = async (label: string) => {
		const item = await vi.waitFor(() => {
			const item = option(label);
			expect(item).toBeDefined();
			return item;
		});
		await act(async () => item?.click());
	};
	const retryLabel = "Couldn’t load work groups. Retry";
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkGroupSelect onChange={onChange} />
				</QueryClientProvider>,
			);
		});
		await act(async () => trigger()?.click());
		expect(option("Loading work groups…")?.getAttribute("aria-disabled")).toBe(
			"true",
		);
		await act(async () => pending.reject(new Error("Groups failed")));
		await choose(retryLabel);
		await vi.waitFor(() => expect(readPage).toHaveBeenCalledTimes(2));

		await act(async () => trigger()?.click());
		await choose("Load more groups");
		await vi.waitFor(() => expect(readPage).toHaveBeenCalledTimes(3));
		await act(async () => trigger()?.click());
		await choose(retryLabel);
		await vi.waitFor(() => expect(readPage).toHaveBeenCalledTimes(4));

		expect(readPage.mock.calls).toEqual([[0], [0], [1], [1]]);
		expect(onChange).not.toHaveBeenCalled();
		expect(trigger()?.textContent).toBe("All work groups");
		await act(async () => trigger()?.click());
		await vi.waitFor(() => expect(option("Second group")).toBeDefined());
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});
