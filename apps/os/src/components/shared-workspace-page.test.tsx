import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	open: vi.fn(),
	access: vi.fn(),
	client: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osCollaborators: {
			open: api.open,
			access: api.access,
			askAccess: vi.fn(),
		},
		osWorkspaces: { workspaces: {} },
		osAppRuntime: { client: api.client },
	},
	osAppRuntimeCall: vi.fn(),
	// No event stream here, so the page keeps its own access check.
	osWorkspaceEventStream: vi.fn(async () => {
		throw new Error("Unreachable");
	}),
}));
vi.mock("@/lib/workspace-presence", () => ({
	useWorkspacePresence: () => [],
}));

vi.mock("@/components/app-runtime-frame", () => ({
	AppRuntimeFrame: ({ html }: { html: string }) => (
		<iframe title="Shared app" srcDoc={html} />
	),
}));

import { osQuery } from "@/lib/os-query-options";
import { SharedWorkspacePage } from "./shared-workspace-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
let root: Root | undefined;

async function renderPage(
	apps: Array<Record<string, unknown>> = [],
	beforeOpening?: (client: QueryClient) => Promise<void>,
) {
	api.open.mockResolvedValue({
		workspace: { id: WORKSPACE_ID, title: "Launch plan" },
		role: "use",
		apps,
	});
	api.access.mockResolvedValue({ role: "use" });
	const container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	await beforeOpening?.(client);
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
		(button) => button.textContent === "Try again",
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

it("opens from a share link without an error from the check before it", async () => {
	api.access.mockRejectedValueOnce({ code: "FORBIDDEN", status: 403 });
	const container = await renderPage([], async (client) => {
		await client.prefetchQuery(
			osQuery.osCollaborators.access.queryOptions({
				input: { workspaceId: WORKSPACE_ID },
			}),
		);
		// The page's own check is still running.
		api.access.mockReturnValue(new Promise(() => undefined));
	});
	expect(api.access).toHaveBeenCalledTimes(2);
	expect(container.textContent).toContain("Launch plan");
	expect(container.textContent).not.toContain("Could not verify");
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

const browserFiles = {
	"client.tsx":
		'import { value } from "./data.js"; document.body.textContent = value;',
	"data.js": 'export const value = "Shared app opened";',
};

it.each(["client.js", "client.ts", "client.tsx", "legacy"])(
	"opens %s with the browser modules or the older API response",
	async (entry) => {
		const legacy = entry === "legacy";
		const files = {
			[legacy ? "client.js" : entry]: browserFiles["client.tsx"],
			"data.js": browserFiles["data.js"],
		};
		api.client.mockResolvedValue({
			session: "fictional-session",
			expiresAt: 123,
			role: "use",
			revisionId: "fictional-revision",
			revision: 1,
			settings: {},
			grants: [],
			client: legacy
				? 'document.body.textContent = "Legacy app opened";'
				: files[entry],
			...(!legacy ? { files } : {}),
		});
		const container = await renderPage([
			{ id: "fictional-app", name: "Shared app", entry: "tedix:runtime/v1" },
		]);
		await act(() =>
			vi.waitFor(() =>
				expect(container.querySelector("iframe")).not.toBeNull(),
			),
		);
		const html = container.querySelector("iframe")!.getAttribute("srcdoc")!;
		expect(html).toContain(legacy ? "Legacy app opened" : "tedix-file:data.js");
		if (!legacy)
			expect(html).toContain(
				btoa(browserFiles["data.js"] + "\n//# sourceURL=data.js"),
			);
		expect(container.textContent).not.toContain("This app is unavailable");
	},
);
