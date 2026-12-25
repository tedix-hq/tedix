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

function clickRetry(host: HTMLElement) {
	const retry = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Retry",
	);
	if (!retry) throw new Error("Retry button not found");
	return act(async () => retry.click());
}

it("recovers from an initial history load failure on Retry", async () => {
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
			expect(host.querySelector('[role="alert"]')).not.toBeNull();
		});
		await clickRetry(host);

		await vi.waitFor(() => {
			expect(host.querySelector('[role="alert"]')).toBeNull();
			expect(host.textContent).toContain("No decisions yet");
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("keeps workspace decisions visible after a failed refresh and clears the notice on Retry", async () => {
	const workspaceId = "00000000-0000-4000-8000-000000000001";
	const notice = "History could not be refreshed. Showing earlier results.";
	list
		.mockReset()
		.mockResolvedValueOnce({
			data: [
				{
					id: "earlier-approval",
					status: "approved",
					payload: {},
					review: { summary: "Create a draft" },
					createdAt: "2026-09-22T10:00:00Z",
					expiresAt: "2026-09-22T11:00:00Z",
				},
			],
			pagination: { hasMore: false },
		})
		.mockRejectedValueOnce(new Error("History unavailable"))
		.mockResolvedValueOnce({ data: [], pagination: { hasMore: false } });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const historyText = () => host.querySelector("ol")?.textContent;
	vi.useFakeTimers();
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ActivityHistory tediNames={{}} workspaceId={workspaceId} />
				</QueryClientProvider>,
			),
		);
		await act(async () => vi.advanceTimersByTimeAsync(1));
		expect(historyText()).toContain("Create a draft");

		// What a live change notice does: read the history again.
		await act(async () => {
			void client.invalidateQueries();
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(host.textContent).toContain(notice);
		expect(historyText()).toContain("Create a draft");

		await clickRetry(host);
		await act(async () => vi.advanceTimersByTimeAsync(1));
		expect(host.textContent).not.toContain(notice);
		expect(host.textContent).toContain("No decisions in this workspace yet");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.useRealTimers();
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
		await clickRetry(host);

		await vi.waitFor(() => {
			expect(
				host.querySelector('[role="status"][aria-label="Loading history"]'),
			).not.toBeNull();
		});
		expect(host.textContent).not.toContain("App actions could not be loaded.");
		await act(async () => release());
		await vi.waitFor(() => {
			expect(host.textContent).toContain("No activity yet");
			expect(host.textContent).not.toContain(
				"App actions could not be loaded.",
			);
		});
		expect(getRecentActivity).toHaveBeenCalledTimes(2);
		expect(list).toHaveBeenCalledTimes(1);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
