import { expect, it, vi } from "vite-plus/test";
import { orderedPins, SidebarPins } from "./sidebar-pins";

it("keeps the mixed order, drops unpinned chats and uses current titles without duplicating chat pins", () => {
	const app = { kind: "app" as const, id: "one", title: "Calendar" };
	const file = { kind: "file" as const, id: "one", title: "Plans" };
	const chat = { kind: "chat" as const, id: "chat", title: "Renamed" };
	const latest = { kind: "chat" as const, id: "new", title: "New pin" };
	expect(
		orderedPins(
			[file, { kind: "chat", id: "gone" }, { kind: "chat", id: "chat" }, app],
			[latest, chat],
		),
	).toEqual([file, chat, app, latest]);
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { SidebarProvider } from "./kumo/sidebar";
const save = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<typeof import("@tanstack/react-router")>()),
	useNavigate: () => vi.fn(),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsPreferences: () => ({
		query: {
			data: {
				preferences: {
					sidebarPins: [{ kind: "file", title: "Report", id: "one" }],
				},
			},
		},
		save: { mutate: save },
	}),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			gadgets: { search: vi.fn() },
			outputs: { library: vi.fn() },
		},
		tedis: { list: vi.fn() },
		kernelRuntime: {
			listConversations: async () => ({
				conversations: [
					{ id: "home:new", title: "Review", pinnedAt: "2026-01-01" },
				],
			}),
		},
		workspaceUnread: { recentChats: async () => ({ chats: [] }) },
		apps: { list: async () => ({ data: [{ id: "two", name: "Calendar" }] }) },
	},
}));

it("adds an app after existing pins without copying chat titles to settings", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<SidebarProvider>
						<SidebarPins />
					</SidebarProvider>
				</QueryClientProvider>,
			),
		);
		const click = async (label: string) => {
			const button = await vi.waitFor(async () => {
				await act(async () => {
					await new Promise((resolve) => setTimeout(resolve, 0));
				});
				const match = Array.from(document.querySelectorAll("button")).find(
					(b) =>
						!b.disabled &&
						(b.textContent === label || b.getAttribute("aria-label") === label),
				);
				if (!match)
					throw new Error(
						label + " missing: " + document.body.textContent?.slice(0, 200),
					);
				return match;
			});
			await act(async () => button.click());
		};
		await click("Pin to sidebar");
		await click("Calendar");
		expect(save.mock.calls[0]?.[0].sidebarPins).toEqual([
			{ kind: "file", title: "Report", id: "one" },
			{ kind: "chat", id: "home:new" },
			{ kind: "app", title: "Calendar", id: "two" },
		]);
		const pins = host.querySelectorAll('[draggable="true"]');
		const start = new Event("dragstart", { bubbles: true });
		Object.defineProperty(start, "dataTransfer", {
			value: { setData: vi.fn() },
		});
		act(() => {
			pins[1]!.dispatchEvent(start);
			pins[0]!.dispatchEvent(new Event("drop", { bubbles: true }));
		});
		expect(save.mock.calls[1]?.[0].sidebarPins).toEqual([
			{ kind: "chat", id: "home:new" },
			{ kind: "file", title: "Report", id: "one" },
		]);
	} finally {
		act(() => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
