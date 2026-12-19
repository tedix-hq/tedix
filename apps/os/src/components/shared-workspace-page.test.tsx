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
	await act(() =>
		vi.waitFor(() =>
			expect(
				container.querySelector('[aria-label="Opening workspace"]'),
			).toBeNull(),
		),
	);
	return container;
}

afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

it("shows readable errors and retries opening and checking workspace access", async () => {
	api.open
		.mockRejectedValueOnce(new Error("Malformed Orpc Error Response"))
		.mockResolvedValue({
			workspace: { id: WORKSPACE_ID, title: "Launch plan" },
			role: "use",
			apps: [],
		});
	api.access
		.mockRejectedValueOnce(new TypeError("Failed to fetch"))
		.mockResolvedValue({ role: "use" });
	const container = await renderPage();

	expect(container.textContent).toContain("Could not open the workspace");
	expect(container.textContent).not.toContain("Malformed Orpc Error Response");
	const retry = async () => {
		const button = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "Retry",
		);
		expect(button).toBeDefined();
		await act(async () => button!.click());
	};

	await retry();
	await act(() =>
		vi.waitFor(() =>
			expect(container.textContent).toContain(
				"Could not verify workspace access",
			),
		),
	);
	expect(container.textContent).not.toContain("Failed to fetch");
	expect(container.textContent).not.toContain("Launch plan");

	await retry();
	await act(() =>
		vi.waitFor(() => expect(container.textContent).toContain("Launch plan")),
	);
	expect(api.open).toHaveBeenCalledTimes(2);
	expect(api.access).toHaveBeenCalledTimes(2);
});

it("pauses access reads while hidden and shows revoked access on return", async () => {
	api.open.mockResolvedValue({
		workspace: { id: WORKSPACE_ID, title: "Launch plan" },
		role: "use",
		apps: [],
	});
	api.access.mockResolvedValue({ role: "use" });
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
		expect(api.access).toHaveBeenCalledTimes(reads + 1);
		expect(container.textContent).toContain("You don't have access");
	} finally {
		Reflect.deleteProperty(document, "visibilityState");
		window.dispatchEvent(new Event("visibilitychange"));
		vi.useRealTimers();
	}
});

it("keeps the page mounted with a retryable warning when a later access read fails", async () => {
	api.open.mockResolvedValue({
		workspace: { id: WORKSPACE_ID, title: "Launch plan" },
		role: "use",
		apps: [],
	});
	api.access
		.mockResolvedValueOnce({ role: "use" })
		.mockRejectedValueOnce(new TypeError("Failed to fetch"))
		.mockResolvedValue({ role: "use" });
	const container = await renderPage();
	await act(() =>
		vi.waitFor(() => expect(container.textContent).toContain("Launch plan")),
	);
	await act(() =>
		vi.waitFor(
			() =>
				expect(container.textContent).toContain(
					"Could not verify workspace access",
				),
			{
				timeout: 6_000,
			},
		),
	);
	expect(container.textContent).toContain("Launch plan");
	const retry = Array.from(container.querySelectorAll("button")).find(
		(button) => button.textContent === "Retry",
	);
	expect(retry).toBeDefined();
	await act(async () => retry!.click());
	await act(() =>
		vi.waitFor(() =>
			expect(container.textContent).not.toContain(
				"Could not verify workspace access",
			),
		),
	);
	expect(container.textContent).toContain("Launch plan");
});
