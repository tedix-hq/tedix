import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
const api = vi.hoisted(() => ({
	getBrowserTakeoverStatus: vi.fn(),
	resolve: vi.fn(),
}));
const getOutput = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
	osApi: { tediApprovals: api, osWorkspaces: { outputs: { get: getOutput } } },
}));
import { BrowserTakeoverLiveView } from "./browser-takeover-live-view";
import { ChatBrowserHandoff } from "./chat-browser-handoff";
import { ChatSurfacePicker } from "./chat-surface-picker";
import { ChatPanelContext, type ChatPanelTab } from "./chat-panel-context";
import { ChatPanelTabBody } from "./chat-panel-tabs";
import { linkedPullRequests, supportsTerminal } from "./chat-panel-connections";
import { appendTerminalOutput } from "./machine-view-app";
import { useChatRail } from "./chat-rail";
import type { Machine } from "@tedix/api-contract/schemas/machines";
import type { WorkspaceSource } from "@/lib/workspace-sources";
import type { WorkspaceCloudBrowserAction } from "@tedix/api-contract/schemas/workspace-chat-actions";

const listPending = vi.hoisted(() => vi.fn());
vi.mock("@/lib/query-options/approvals", () => ({
	pendingApprovalsQueryOptions: () => ({
		queryKey: ["pending"],
		queryFn: listPending,
	}),
}));

vi.mock("./work-item-run", async (original) => ({
	...(await original<typeof import("./work-item-run")>()),
	useWorkItemRunRead: () => ({
		run: { attemptId: "attempt", live: false, steps: [] },
		attempt: {
			outcome: "succeeded",
			runtimeState: "finished",
			startedAt: "2026-12-30T12:00:00Z",
			finishedAt: "2026-12-30T12:02:00Z",
		},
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
	getOutput.mockReset();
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
	const scrolled: unknown[] = [];
	const cloudUrl = (owner: string) =>
		`https://live.browser.run/ui/view?mode=full&wss=${owner}-${revision}`;
	const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
		expect(url).toBe("/workspace/workspace-1/chat");
		expect(init.cache).toBe("no-store");
		const action = JSON.parse(String(init.body)) as WorkspaceCloudBrowserAction;
		expect(action.conversationId).toBe("conversation-1");
		const command = action.command;
		commands.push(command.type);
		if (command.type === "scroll") scrolled.push(command);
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
	// The watched page takes no input; the wheel scrolls it from outside.
	const layer = host.querySelector('[aria-label^="Shown page"]')!;
	await act(async () => {
		layer.dispatchEvent(
			new WheelEvent("wheel", { deltaY: 240, cancelable: true }),
		);
	});
	expect(scrolled).toEqual([{ type: "scroll", revision: "2", deltaY: 240 }]);
	await act(async () => {
		Array.from(host.querySelectorAll("button"))
			.find((button) => button.textContent === "Take control")!
			.click();
	});
	expect(host.querySelector("iframe")?.src).toBe(cloudUrl("person"));
	expect(commands.filter((command) => command !== "status")).toEqual([
		"open",
		"give",
		"scroll",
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

it("moves focus between available choices in the empty chat panel", async () => {
	const sideChat = vi.fn();
	const browser = vi.fn();
	const picker = document.body.appendChild(document.createElement("div"));
	const pickerRoot = createRoot(picker);
	try {
		const render = (withBrowser: boolean) =>
			act(async () =>
				pickerRoot.render(
					<ChatSurfacePicker
						personal={false}
						panel={null}
						sideChat={sideChat}
						browser={withBrowser ? browser : undefined}
					/>,
				),
			);
		const press = (key: string) =>
			document.activeElement!.dispatchEvent(
				new KeyboardEvent("keydown", { key, bubbles: true }),
			);
		await render(false);
		const group = picker.querySelector<HTMLElement>('[role="group"]')!;
		const sideChatButton = picker.querySelector('[aria-label="Side chat"]');
		group.focus();
		press("ArrowDown");
		expect(document.activeElement).toBe(sideChatButton);

		await render(true);
		const browserButton = picker.querySelector('[aria-label="Browser"]');
		press("ArrowDown");
		expect(document.activeElement).toBe(browserButton);
		press("ArrowUp");
		expect(document.activeElement).toBe(sideChatButton);
		expect(sideChat).not.toHaveBeenCalled();
		expect(browser).not.toHaveBeenCalled();
	} finally {
		await act(async () => pickerRoot.unmount());
		picker.remove();
	}
});

it("opens the Subagents tab from the picker and the delegated run from its row", async () => {
	const open = vi.fn();
	const items = {
		runs: [
			{
				workItemId: "task",
				title: "Research",
				executor: "codex",
				delegated: true,
			},
			{ workItemId: "linked", title: "Linked Work", executor: "" },
		],
		files: [],
	};
	function Panel() {
		const [tab, setTab] = useState<ChatPanelTab>();
		const panel = {
			open: (next: ChatPanelTab) => {
				open(next);
				if (next.kind === "subagents") setTab(next);
			},
			publish: vi.fn(),
		};
		return (
			<ChatPanelContext.Provider value={panel}>
				{tab ? (
					<ChatPanelTabBody tab={tab} items={items} />
				) : (
					<ChatSurfacePicker personal={false} panel={panel} items={items} />
				)}
			</ChatPanelContext.Provider>
		);
	}
	root = createRoot(host);
	await act(async () => root.render(<Panel />));
	const group = host.querySelector('[aria-label="Open beside this chat"]')!;
	await act(async () => {
		group.dispatchEvent(
			new KeyboardEvent("keydown", { key: "a", bubbles: true }),
		);
	});
	const list = host.querySelector('[role="tabpanel"][aria-label="Subagents"]');
	const row = list?.querySelector<HTMLAnchorElement>(
		'a[href="/work/items/task"]',
	);
	expect(list?.querySelectorAll("li")).toHaveLength(1);
	expect(row?.textContent).toContain("Research");
	expect(row?.textContent).toContain("Done");
	expect(row?.textContent).toContain("2m");
	await act(async () => row!.click());
	expect(open).toHaveBeenLastCalledWith({
		kind: "run",
		id: "task",
		title: "Research",
		executor: "codex",
	});
});

it("shows the saved title of a file linked in chat before opening it", async () => {
	getOutput.mockResolvedValue({ output: { title: "Launch notes" } });
	const open = vi.fn();
	root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<ChatSurfacePicker
					personal={false}
					panel={{ open, publish: vi.fn() }}
					items={{ runs: [], files: [{ id: "output", title: "File" }] }}
				/>
			</QueryClientProvider>,
		),
	);
	await act(async () =>
		host.querySelector<HTMLButtonElement>('[aria-label="Files"]')!.click(),
	);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	expect(host.textContent).toContain("Launch notes");
	expect(open).not.toHaveBeenCalled();
});

it("explains missing connections and opens only a selected linked device, terminal or pull request", async () => {
	const source = (
		resourceType: string,
		providerResourceId: string,
	): WorkspaceSource => ({
		id: providerResourceId,
		name: providerResourceId,
		providerId: "github",
		resourceType,
		providerResourceId,
		connectionScope: "tenant",
		metadata: {},
		updatedAt: "2026-01-01T00:00:00Z",
	});
	const repository = source("repository", "Example/demo");
	const requests = linkedPullRequests([
		repository,
		source("pull_request", "https://github.com/example/demo/pull/42/files"),
		source("pull_request", "https://github.com/example/demo/pull/42"),
		source("pull_request", "https://github.com/example/other/pull/42"),
		source("pull_request", "https://github.com.evil.test/example/demo/pull/42"),
	]).requests;
	expect(requests).toEqual([
		{ path: "example/demo/pull/42", title: "example/demo #42" },
	]);

	const machine: Machine = {
		machineName: "Test Mac",
		online: true,
		executors: [],
		cliVersion: null,
		lastSeenAt: "2026-01-01T00:00:00Z",
		device: {
			deviceId: "test-device",
			linkedBy: { userId: "owner", name: null },
			linkedAt: "2026-01-01T00:00:00Z",
		},
		machineTools: [
			"read_health",
			"terminal_open",
			"terminal_write",
			"terminal_read",
			"terminal_close",
		],
	};
	expect(supportsTerminal(machine, "teammate")).toBe(false);
	expect(supportsTerminal({ ...machine, online: false }, "owner")).toBe(false);
	const open = vi.fn();
	root = createRoot(host);
	const picker = (connected: boolean) => (
		<ChatSurfacePicker
			personal
			pullRequests={connected}
			panel={{ open, publish: vi.fn() }}
			connections={{
				terminals:
					connected && supportsTerminal(machine, "owner") ? [machine] : [],
				devices: connected ? [machine] : [],
				requests: connected ? requests : [],
				terminalReason: "Connect your terminal.",
				deviceReason: "Select a supported device.",
				pullRequestReason: "Link a pull request.",
			}}
		/>
	);
	const choice = (name: string) =>
		host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
	const clickText = (text: string) =>
		Array.from(host.querySelectorAll("button"))
			.find((b) => b.textContent === text)!
			.click();
	await act(async () => root.render(picker(false)));
	for (const name of ["Terminal", "Device", "Pull request"]) {
		expect(choice(name).disabled).toBe(true);
		expect(choice(name).getAttribute("aria-description")).toBeTruthy();
	}
	const listed = Array.from(host.querySelectorAll("[data-choice]"), (row) =>
		row.getAttribute("aria-label"),
	);
	expect(listed).toHaveLength(9);
	expect(listed[0]).toBe("Browser");
	expect(choice("Pull request").textContent).toContain("Update the Tedix app");
	await act(async () => root.render(picker(true)));
	await act(async () => choice("Terminal").click());
	expect(open).not.toHaveBeenCalled();
	await act(async () => clickText("Test Mac"));
	expect(open).toHaveBeenLastCalledWith({
		kind: "terminal",
		id: "test-device",
		title: "Test Mac",
	});
	await act(async () => choice("Device").click());
	await act(async () => clickText("Test Mac"));
	expect(open).toHaveBeenLastCalledWith({
		kind: "device",
		id: "test-device",
		title: "Test Mac",
	});
	await act(async () => choice("Pull request").click());
	expect(
		host.querySelector(
			'[data-tedix-person-browser-action="pull-request:example/demo/pull/42"]',
		)?.textContent,
	).toBe("example/demo #42");
});

it("advances the terminal cursor without treating command output as runner metadata", () => {
	const session = appendTerminalOutput(
		{ id: "owned-terminal", offset: 0, output: "", ended: false },
		"status: running\noffset: 0\nnext offset: 44\noutput:\nstatus: ended with exit code 0\nnext offset: 1\n",
	);
	expect(session).toMatchObject({
		offset: 44,
		ended: false,
		output: "status: ended with exit code 0\nnext offset: 1\n",
	});
	expect(
		appendTerminalOutput(
			session,
			"status: ended with exit code 0\noffset: 44\nnext offset: 44\noutput:\n(no new output)",
		),
	).toEqual({ ...session, ended: true });
});
