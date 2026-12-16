import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { list, getRecentActivity } = vi.hoisted(() => ({
	list: vi.fn(),
	getRecentActivity: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tediApprovals: { list },
		analytics: { getRecentActivity },
	},
}));

import { ActivityHistory } from "./activity-history";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("shows skeleton rows while loading, then a retryable error, then the empty history", async () => {
	let fail!: (error: Error) => void;
	list
		.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					fail = reject;
				}),
		)
		.mockResolvedValueOnce({
			data: [],
			pagination: { hasMore: false },
		});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ActivityHistory only="approvals" tediNames={{}} />
				</QueryClientProvider>,
			),
		);
		expect(
			host.querySelector('[role="status"][aria-label="Loading history"]'),
		).not.toBeNull();

		await act(async () => fail(new Error("History unavailable")));
		await vi.waitFor(() => {
			expect(host.querySelector('[role="alert"]')?.textContent).toContain(
				"History could not be loaded",
			);
		});
		expect(host.textContent).not.toContain("Reload and try again");
		const retry = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Retry",
		);
		expect(retry).toBeDefined();
		await act(async () => retry?.click());

		await vi.waitFor(() => {
			expect(host.querySelector('[role="alert"]')).toBeNull();
			expect(host.textContent).toContain("0 shown");
		});
		expect(list).toHaveBeenCalledTimes(2);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("retries only the failed read when one of two fails", async () => {
	list
		.mockReset()
		.mockResolvedValue({ data: [], pagination: { hasMore: false } });
	let release!: () => void;
	getRecentActivity
		.mockReset()
		.mockRejectedValueOnce(new Error("Actions unavailable"))
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ items: [] });
				}),
		);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const findRetry = () =>
		[...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Retry",
		);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ActivityHistory tediNames={{}} />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => {
			expect(host.textContent).toContain("App actions could not be loaded.");
		});
		expect(host.textContent).not.toContain("Reload to try again");
		const listCalls = list.mock.calls.length;
		await act(async () => findRetry()?.click());

		await vi.waitFor(() => {
			expect(host.textContent).toContain("Loading actions…");
		});
		expect(host.textContent).not.toContain("App actions could not be loaded.");
		await act(async () => release());
		await vi.waitFor(() => {
			expect(host.textContent).not.toContain(
				"App actions could not be loaded.",
			);
		});
		expect(getRecentActivity).toHaveBeenCalledTimes(2);
		expect(list).toHaveBeenCalledTimes(listCalls);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
