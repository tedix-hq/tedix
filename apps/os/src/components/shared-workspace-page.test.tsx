import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	open: vi.fn(),
	access: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osCollaborators: { open: api.open, access: api.access },
		osWorkspaces: { workspaces: {} },
		osAppRuntime: {},
	},
	osAppRuntimeCall: vi.fn(),
}));
vi.mock("@/lib/workspace-presence", () => ({
	useWorkspacePresence: () => [],
}));

import { SharedWorkspacePage } from "./shared-workspace-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
let root: Root | undefined;

async function renderPage() {
	api.open.mockResolvedValue({
		workspace: { id: WORKSPACE_ID, title: "Launch plan" },
		role: "use",
		apps: [],
	});
	api.access.mockResolvedValue({ role: "use" });
	const container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	await act(async () => {
		root!.render(
			<QueryClientProvider client={client}>
				<SharedWorkspacePage workspaceId={WORKSPACE_ID} />
			</QueryClientProvider>,
		);
	});
	return container;
}

async function retry(container: HTMLElement) {
	const button = Array.from(container.querySelectorAll("button")).find(
		(button) => button.textContent === "Retry",
	);
	if (!button) throw new Error("Missing retry action");
	await act(async () => button.click());
}

afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

it("shows readable errors and retries opening and checking workspace access", async () => {
	api.open.mockRejectedValueOnce(new Error("Malformed Orpc Error Response"));
	api.access.mockRejectedValueOnce(new TypeError("Failed to fetch"));
	const container = await renderPage();

	expect(container.textContent).not.toContain("Malformed Orpc Error Response");
	await retry(container);
	await act(() =>
		vi.waitFor(() =>
			expect(container.querySelector('[role="alert"]')).not.toBeNull(),
		),
	);
	expect(container.textContent).not.toContain("Failed to fetch");
	expect(container.textContent).not.toContain("Launch plan");

	await retry(container);
	await act(() =>
		vi.waitFor(() => expect(container.textContent).toContain("Launch plan")),
	);
	expect(api.open).toHaveBeenCalledTimes(2);
	expect(api.access).toHaveBeenCalledTimes(2);
});

it("pauses access reads while hidden and shows revoked access on return", async () => {
	const container = await renderPage();
	vi.useFakeTimers();
	try {
		await act(() => vi.advanceTimersByTimeAsync(100));
		const reads = api.access.mock.calls.length;
		expect(reads).toBeGreaterThan(0);
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "hidden",
		});
		window.dispatchEvent(new Event("visibilitychange"));
		await act(() => vi.advanceTimersByTimeAsync(120_000));
		expect(api.access).toHaveBeenCalledTimes(reads);
		api.access.mockRejectedValue({ code: "FORBIDDEN", status: 403 });
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "visible",
		});
		await act(async () => {
			window.dispatchEvent(new Event("visibilitychange"));
			await vi.advanceTimersByTimeAsync(100);
		});
		expect(container.querySelector("[data-access-denied]")).not.toBeNull();
		expect(container.textContent).not.toContain("Launch plan");
	} finally {
		Reflect.deleteProperty(document, "visibilityState");
		window.dispatchEvent(new Event("visibilitychange"));
		vi.useRealTimers();
	}
});

it("keeps the page mounted with a retryable warning when a later access read fails", async () => {
	api.access
		.mockResolvedValueOnce({ role: "use" })
		.mockRejectedValueOnce(new TypeError("Failed to fetch"));
	const container = await renderPage();
	const heading = container.querySelector("h1");
	expect(heading?.textContent).toBe("Launch plan");
	await act(() =>
		vi.waitFor(
			() =>
				expect(
					container.querySelector("[data-refresh-warning]"),
				).not.toBeNull(),
			{
				timeout: 6_000,
			},
		),
	);
	expect(heading?.isConnected).toBe(true);
	await retry(container);
	await act(() =>
		vi.waitFor(() =>
			expect(container.querySelector("[data-refresh-warning]")).toBeNull(),
		),
	);
	expect(heading?.isConnected).toBe(true);
});
