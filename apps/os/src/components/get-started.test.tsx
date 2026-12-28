import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const {
	completeWelcome,
	getConnectionsOverview,
	getUserConnections,
	recentChats,
} = vi.hoisted(() => ({
	completeWelcome: vi.fn(async () => ({ completed: true })),
	getConnectionsOverview: vi.fn(),
	getUserConnections: vi.fn(),
	recentChats: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		connections: { getConnectionsOverview, getUserConnections },
		members: { listMembers: async () => ({ data: [] }) },
		workspaceUnread: { recentChats },
		osWorkspaces: { workspaces: { list: async () => ({ items: [] }) } },
		userProfile: {
			completeWelcome,
			getMine: async () => ({ welcomeCompleted: true }),
		},
		userSettings: {
			getContext: async () => ({
				organization: { id: "org-1", type: "personal" },
				authority: { permissions: [] },
			}),
		},
		dispatcherHealth: { list: async () => ({ data: [] }) },
	},
	osChatMutationApi: {},
}));
vi.mock("@/components/kumo/link-provider", () => ({
	OsRouterLink: ({ children }: { children: ReactNode }) => (
		<a href="/">{children}</a>
	),
}));

import { SidebarProvider } from "@/components/kumo/sidebar";
import { osQuery } from "@/lib/os-query-options";
import { GetStartedChecklist, GetStartedEntry } from "./get-started";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** An unnamed account; an app reference alone does not make it connected. */
const account = (scope: "tenant" | "user", hasStoredGrant?: boolean) => ({
	provider: { appId: "notion", name: "Notion" },
	scope,
	hasStoredGrant,
	references: [{ appId: "app-1" }],
});

const stepMark = (title: string) =>
	[...document.querySelectorAll("li")]
		.find((item) => item.textContent?.includes(title))
		?.querySelector("[aria-label]")
		?.getAttribute("aria-label");

beforeEach(() => {
	recentChats.mockReset().mockResolvedValue({ chats: [] });
	getConnectionsOverview.mockReset().mockResolvedValue({ rows: [], total: 0 });
});

it("ticks the first question and counts it once the first chat is sent", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SidebarProvider>
						<GetStartedEntry onOpen={() => {}} />
					</SidebarProvider>
					<GetStartedChecklist onClose={() => {}} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() =>
			expect(stepMark("Ask your first question")).toBe("Not done yet"),
		);
		expect(host.textContent).toContain("0 of 4");

		recentChats.mockResolvedValue({
			chats: [
				{
					workspaceId: "private",
					workspaceName: "Private",
					conversationId: "first",
					title: null,
					lastMessageAt: "2026-12-28T09:00:00.000Z",
				},
			],
		});
		// What a sent message and the server's "unread" notice both do.
		await act(() =>
			client.invalidateQueries({ queryKey: osQuery.workspaceUnread.key() }),
		);
		await vi.waitFor(() =>
			expect(stepMark("Ask your first question")).toBe("Done"),
		);
		expect(host.textContent).toContain("1 of 4");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it.each([
	{ name: "a shared account", shared: true, personal: false, done: true },
	{
		name: "an unnamed personal sign-in",
		shared: false,
		personal: true,
		done: true,
	},
	{ name: "no account", shared: undefined, personal: false, done: false },
])(
	"shows Connect your tools from stored accounts with $name",
	async ({ shared, personal, done }) => {
		getConnectionsOverview.mockImplementation(async ({ scope }) => ({
			rows: [
				scope === "organization"
					? account("tenant", shared)
					: account("user", personal),
			],
			total: 1,
		}));
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const client = new QueryClient();
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<GetStartedChecklist onClose={() => {}} />
					</QueryClientProvider>,
				);
			});
			await vi.waitFor(() => {
				expect(stepMark("Connect your tools")).toBe(
					done ? "Done" : "Not done yet",
				);
			});
			expect(getUserConnections).not.toHaveBeenCalled();
			for (const [input] of getConnectionsOverview.mock.calls)
				expect(input.accountChecks).toBe("later");
		} finally {
			await act(async () => root.unmount());
			client.clear();
			host.remove();
		}
	},
);

it("lets the person skip the computer step and counts it as done", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SidebarProvider>
						<GetStartedEntry onOpen={() => {}} />
					</SidebarProvider>
					<GetStartedChecklist onClose={() => {}} />
				</QueryClientProvider>,
			);
		});
		const skip = () =>
			document.querySelector<HTMLButtonElement>('[aria-label^="Skip:"]');
		await vi.waitFor(() => expect(skip()).not.toBeNull());
		await act(async () => skip()?.click());
		await vi.waitFor(() =>
			expect(stepMark("Set up this computer")).toBe("Skipped"),
		);
		expect(completeWelcome).toHaveBeenCalledWith({ skipComputerStep: true });
		expect(host.textContent).toContain("1 of 4");
		expect(skip()).toBeNull();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
