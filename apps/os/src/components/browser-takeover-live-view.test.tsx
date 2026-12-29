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
import { ChatSurfacePicker } from "./chat-surface-picker";
import { useChatRail } from "./chat-rail";
import type { WorkspaceCloudBrowserAction } from "@tedix/api-contract/schemas/workspace-chat-actions";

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
	localStorage.removeItem("tedix-chat-rail-open");
	localStorage.removeItem("tedix-chat-browser-docked");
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

it("opens a Browser tab on the web and replaces its authenticated view on each handoff", async () => {
	let state: "closed" | "person" | "tedi" = "closed";
	let revision = 0;
	const commands: string[] = [];
	const cloudUrl = (owner: string) =>
		`https://live.browser.run/ui/view?mode=full&wss=${owner}-${revision}`;
	const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
		expect(url).toBe("/workspace/workspace-1/chat");
		expect(init.cache).toBe("no-store");
		const action = JSON.parse(String(init.body)) as WorkspaceCloudBrowserAction;
		expect(action.conversationId).toBe("conversation-1");
		const command = action.command;
		commands.push(command.type);
		if (command.type === "open") {
			expect(command.url).toBe("https://example.com/");
			state = "person";
			revision++;
		}
		if (command.type === "give" || command.type === "take") {
			expect(command.revision).toBe(String(revision));
			state = command.type === "give" ? "tedi" : "person";
			revision++;
		}
		return Response.json(
			state === "closed"
				? { state }
				: {
						state,
						revision: String(revision),
						...(command.type === "status" && {
							view: { url: cloudUrl(state), host: "example.com" },
						}),
					},
		);
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as typeof fetch);
	function Rail() {
		return useChatRail({
			desktop: true,
			room: null,
			cloudBrowser: {
				workspaceId: "workspace-1",
				conversationId: "conversation-1",
			},
		}).panel;
	}
	localStorage.setItem("tedix-chat-rail-open", "open");
	root = createRoot(host);
	await act(async () => root.render(<Rail />));
	expect(fetchMock).not.toHaveBeenCalled();
	await act(async () => {
		Array.from(host.querySelectorAll("button"))
			.find((button) => button.getAttribute("aria-label") === "Browser")!
			.click();
	});
	expect(
		host.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
	).toBe("Browser");
	await vi.waitFor(() => expect(host.querySelector("input")).not.toBeNull());
	const input = host.querySelector("input")!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(input, "example.com");
		input.dispatchEvent(new Event("input", { bubbles: true }));
		input.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await act(async () => {
		host
			.querySelector("form")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
	expect(host.querySelector("iframe")?.src).toBe(cloudUrl("person"));
	const personFrame = host.querySelector("iframe");
	await act(async () => {
		Array.from(host.querySelectorAll("button"))
			.find((button) => button.textContent === "Let Tedi continue")!
			.click();
	});
	expect(host.querySelector("iframe")).not.toBe(personFrame);
	expect(host.querySelector("iframe")?.src).toBe(cloudUrl("tedi"));
	await act(async () => {
		Array.from(host.querySelectorAll("button"))
			.find((button) => button.textContent === "Take control")!
			.click();
	});
	expect(host.querySelector("iframe")?.src).toBe(cloudUrl("person"));
	expect(commands.filter((command) => command !== "status")).toEqual([
		"open",
		"give",
		"take",
	]);
});

it("opens the cloud browser over a narrow screen, which has no side panel", async () => {
	vi.spyOn(globalThis, "fetch").mockImplementation((async () =>
		Response.json({ state: "closed" })) as typeof fetch);
	let openBrowser: (() => void) | null = null;
	function Rail() {
		const rail = useChatRail({
			desktop: false,
			room: null,
			cloudBrowser: { workspaceId: "workspace-1", conversationId: "chat-1" },
		});
		openBrowser = rail.openBrowser;
		return rail.panel;
	}
	root = createRoot(host);
	await act(async () => root.render(<Rail />));
	expect(document.querySelector('[aria-label="Cloud browser"]')).toBeNull();
	await act(async () => openBrowser!());
	await vi.waitFor(() =>
		expect(
			document.querySelector('[role="dialog"] [aria-label="Cloud browser"]'),
		).not.toBeNull(),
	);
	await act(async () =>
		document
			.querySelector<HTMLButtonElement>('[aria-label="Close browser"]')!
			.click(),
	);
	expect(document.querySelector('[role="dialog"][data-open]')).toBeNull();
});

it("opens the selected subagent from the current chat with the panel shortcut", async () => {
	const open = vi.fn();
	root = createRoot(host);
	await act(async () =>
		root.render(
			<ChatSurfacePicker
				personal={false}
				panel={{ open, publish: vi.fn() }}
				items={{
					runs: [{ workItemId: "task", title: "Research", executor: "codex" }],
					files: [],
				}}
			/>,
		),
	);
	const group = host.querySelector('[aria-label="Open a surface"]')!;
	await act(async () => {
		group.dispatchEvent(
			new KeyboardEvent("keydown", { key: "a", bubbles: true }),
		);
	});
	await act(async () =>
		Array.from(host.querySelectorAll("button"))
			.find((b) => b.textContent === "Research")!
			.click(),
	);
	expect(open).toHaveBeenCalledWith({
		kind: "run",
		id: "task",
		title: "Research",
		executor: "codex",
	});
});
