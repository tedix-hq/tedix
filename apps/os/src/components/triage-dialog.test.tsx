import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { osApi } from "@/lib/api";
import { TriageDialog } from "./triage-dialog";

vi.mock("@/lib/api", () => ({
	osApi: { workItems: { list: vi.fn() } },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("retries a failed duplicate search with the same input", async () => {
	const list = vi.mocked(osApi.workItems.list);
	const retryResponse =
		Promise.withResolvers<Awaited<ReturnType<typeof list>>>();
	list.mockRejectedValueOnce(new Error("Search unavailable"));
	list.mockReturnValueOnce(retryResponse.promise);

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const retryButton = () =>
		[...document.body.querySelectorAll("button")].find(
			(button) => button.textContent === "Retry",
		);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<TriageDialog
						exit="duplicate"
						item={{
							id: "proposal",
							title: "New proposal",
							priority: "normal",
							projectId: null,
							accountableOwnerType: null,
							accountableOwnerId: null,
							acceptanceContract: null,
							version: 1,
							createdAt: "2026-01-01T00:00:00Z",
						}}
						projectNames={new Map()}
						viewerId={undefined}
						onClose={vi.fn()}
					/>
				</QueryClientProvider>,
			);
		});
		const input = document.body.querySelector("input");
		expect(input).toBeInstanceOf(HTMLInputElement);
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, " existing ");
			input?.dispatchEvent(new Event("input", { bubbles: true }));
		});

		await vi.waitFor(() => expect(retryButton()?.disabled).toBe(false));
		await act(async () => retryButton()?.click());

		await vi.waitFor(() => expect(retryButton()?.disabled).toBe(true));
		expect(list).toHaveBeenCalledTimes(2);
		expect(list.mock.calls.map(([input]) => input)).toEqual([
			{ titleContains: "existing", limit: 10, offset: 0 },
			{ titleContains: "existing", limit: 10, offset: 0 },
		]);

		await act(async () => {
			retryResponse.resolve({
				data: [],
				pagination: { limit: 10, offset: 0, total: 0, hasMore: false },
			});
		});
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				"No other Work Item matches.",
			),
		);
		expect(retryButton()).toBeUndefined();
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});
