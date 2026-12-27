import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
const api = vi.hoisted(() => ({
	getBrowserTakeoverStatus: vi.fn(),
	resolve: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { tediApprovals: api } }));
import { BrowserTakeoverLiveView } from "./browser-takeover-live-view";
import { ChatBrowserHandoff } from "./chat-browser-handoff";

const listPending = vi.hoisted(() => vi.fn());
vi.mock("@/lib/query-options/approvals", () => ({
	pendingApprovalsQueryOptions: () => ({
		queryKey: ["pending"],
		queryFn: listPending,
	}),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
afterEach(async () => {
	if (root) await act(async () => root.unmount());
	vi.restoreAllMocks();
	api.getBrowserTakeoverStatus.mockReset();
	api.resolve.mockReset();
	listPending.mockReset();
});

async function mount(chat = false) {
	root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider
				client={
					new QueryClient({ defaultOptions: { mutations: { retry: false } } })
				}
			>
				<BrowserTakeoverLiveView approvalId="approval-1" chat={chat} />
			</QueryClientProvider>,
		),
	);
}
async function click() {
	await act(async () => {
		host.querySelector("button")!.click();
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
}
const target = {
	targetId: "tab-1",
	url: "https://live.browser.run/ui/view?fresh=1",
};
const pending = {
	status: "pending",
	sameSession: true,
	urlExpiresAt: new Date(Date.now() + 60000).toISOString(),
	targets: [target],
};
it("drops the control frame when closed and fetches fresh credentials on reopen", async () => {
	api.getBrowserTakeoverStatus
		.mockResolvedValueOnce(pending)
		.mockResolvedValueOnce({
			...pending,
			targets: [{ ...target, url: "https://live.browser.run/ui/view?fresh=2" }],
		});
	await mount();
	await click();
	expect(host.querySelector("iframe")?.src).toBe(target.url);
	await click();
	expect(host.querySelector("iframe")).toBeNull();
	await click();
	expect(host.querySelector("iframe")?.src).toContain("fresh=2");
	expect(api.getBrowserTakeoverStatus).toHaveBeenCalledWith({
		id: "approval-1",
	});
});
it.each([
	{ sameSession: false },
	{ status: "approved" },
	{ urlExpiresAt: "2001-01-01T00:00:00Z" },
	{ targets: [{ ...target, url: "https://attacker.example/" }] },
])("refuses stale, resolved or unsafe control links", async (result) => {
	api.getBrowserTakeoverStatus.mockResolvedValue({ ...pending, ...result });
	await mount();
	await click();
	expect(host.querySelector("iframe")).toBeNull();
	expect(host.textContent).toContain("unavailable");
});

it("returns the same approval only after the person explicitly hands control back", async () => {
	api.getBrowserTakeoverStatus.mockResolvedValue(pending);
	await mount(true);
	await click();
	expect(api.resolve).not.toHaveBeenCalled();
	await click();
	expect(host.querySelector("iframe")).toBeNull();
	expect(api.resolve).toHaveBeenCalledWith(
		expect.objectContaining({ id: "approval-1", status: "approved" }),
	);
});

it("offers the workspace handoff for the matching conversation without a link in its approval", async () => {
	const request = {
		id: "chat-approval",
		actionType: "browser.live_view_takeover",
		description: "Take the disposable tab",
		status: "pending",
		review: { timeout: { expired: false } },
		payload: { conversationId: "chat", workspaceBrowserKey: "test-browser" },
	};
	listPending.mockResolvedValue({
		data: [
			{
				...request,
				id: "other-approval",
				payload: { conversationId: "other" },
			},
			request,
		],
	});
	api.getBrowserTakeoverStatus.mockResolvedValue(pending);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<ChatBrowserHandoff conversationId="chat" />
			</QueryClientProvider>,
		),
	);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	expect(host.textContent).toContain(request.description);
	expect(host.querySelector("iframe")).toBeNull();
	await click();
	expect(host.querySelector("iframe")?.src).toBe(target.url);
	expect(api.getBrowserTakeoverStatus).toHaveBeenCalledWith({ id: request.id });
	expect(host.querySelector("button")?.textContent).toBe("Finish handoff");
});
