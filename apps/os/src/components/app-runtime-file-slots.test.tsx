import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vite-plus/test";
import { EditorFileUnavailable } from "./app-runtime-file-slots";

const api = vi.hoisted(() => ({
	get: vi.fn(),
	restore: vi.fn(),
	list: vi.fn(),
}));
vi.mock("@/lib/api", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/api")>()),
	osApi: {
		osWorkspaces: {
			gadgets: {},
			outputs: { get: api.get, restore: api.restore },
			resources: { list: api.list },
		},
	},
}));

it("stops waiting for a restored binding and lets the user retry", async () => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const archived = { output: { title: "Notes", status: "archived" } };
	const restored = { output: { title: "Notes", status: "active" } };
	api.get.mockImplementationOnce(
		() => new Promise((resolve) => setTimeout(() => resolve(archived), 100)),
	);
	api.get.mockResolvedValue(restored);
	api.restore.mockResolvedValue(restored);
	api.list.mockResolvedValue({ items: [], truncated: false });
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);
	const onRetry = vi.fn();
	const advance = (ms: number) =>
		act(async () => vi.advanceTimersByTimeAsync(ms));

	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<EditorFileUnavailable
						workspaceId="11111111-1111-4111-8111-111111111111"
						slot="doc_33333333333343338333333333333333"
						canRestore
						onRetry={onRetry}
					/>
				</QueryClientProvider>,
			),
		);
		expect(
			host.querySelector('[aria-label="Checking the file"]'),
		).not.toBeNull();
		expect(host.querySelector('[data-slot="alert"]')).toBeNull();
		await advance(101);
		const restoreButton = host.querySelector("button")!;
		expect(restoreButton.textContent).toBe("Restore file");
		await act(async () => restoreButton.click());
		await advance(1);
		expect(
			host.querySelector('[aria-label="Opening the restored file"]'),
		).not.toBeNull();
		const initialRequests = api.list.mock.calls.length;
		await advance(28_000);
		expect(api.list.mock.calls.length).toBeGreaterThan(initialRequests);
		expect(
			host.querySelector('[aria-label="Opening the restored file"]'),
		).not.toBeNull();

		await advance(2_000);
		expect(
			host.querySelector('[aria-label="Opening the restored file"]'),
		).toBeNull();
		const warning = host.querySelector(
			'[data-slot="alert"][data-variant="warning"]',
		);
		expect(warning?.textContent).toContain("the editor couldn't open it yet");
		const requestsAtTimeout = api.list.mock.calls.length;
		await advance(10_000);
		expect(api.list).toHaveBeenCalledTimes(requestsAtTimeout);
		const retryButton = host.querySelector("button")!;
		expect(retryButton.textContent).toBe("Try again");
		await act(async () => retryButton.click());
		expect(onRetry).toHaveBeenCalledOnce();
		expect(api.restore).toHaveBeenCalledOnce();
	} finally {
		act(() => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	}
});
