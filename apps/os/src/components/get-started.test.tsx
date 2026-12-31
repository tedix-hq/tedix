import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const {
	listApps,
	completeWelcome,
	getConnectionsOverview,
	getUserConnections,
	hasChats,
	getMine,
	listWorkspaces,
	toastSuccess,
} = vi.hoisted(() => ({
	listApps: vi.fn(),
	completeWelcome: vi.fn(async () => ({ completed: true })),
	getConnectionsOverview: vi.fn(),
	getUserConnections: vi.fn(),
	hasChats: vi.fn(),
	getMine: vi.fn(),
	listWorkspaces: vi.fn(),
	toastSuccess: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		apps: { list: listApps },
		connections: { getConnectionsOverview, getUserConnections },
		members: { listMembers: async () => ({ data: [] }) },
		workspaceUnread: { hasChats },
		osWorkspaces: { workspaces: { list: listWorkspaces } },
		userProfile: { completeWelcome, getMine },
		userSettings: {
			getContext: async () => ({
				organization: { id: "org-1", type: "personal" },
				authority: { permissions: ["os:read", "os:author"] },
			}),
		},
		dispatcherHealth: { list: async () => ({ data: [] }) },
	},
	osChatMutationApi: {},
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: toastSuccess },
}));
vi.mock("@/components/kumo/link-provider", () => ({
	OsRouterLink: ({ children }: { children: ReactNode }) => (
		<a href="/">{children}</a>
	),
}));

import { SidebarProvider } from "@/components/kumo/sidebar";
import { osQuery } from "@/lib/os-query-options";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { GetStartedEntry } from "./get-started";
import { GetStartedChecklist } from "./get-started-checklist";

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
	listApps
		.mockReset()
		.mockResolvedValue({ data: [], pagination: { hasMore: false } });
	hasChats.mockReset().mockResolvedValue({ hasChats: false });
	getConnectionsOverview.mockReset().mockResolvedValue({ rows: [], total: 0 });
	getMine.mockReset().mockResolvedValue({ welcomeCompleted: true });
	listWorkspaces.mockReset().mockResolvedValue({ items: [] });
	toastSuccess.mockReset();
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

		hasChats.mockResolvedValue({ hasChats: true });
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
	{
		name: "a public app",
		publicApp: true,
		shared: undefined,
		personal: false,
		done: true,
	},
	{ name: "no account", shared: undefined, personal: false, done: false },
])(
	"shows Connect your tools from stored accounts with $name",
	async (fixture) => {
		const { shared, personal, done } = fixture;
		if ("publicApp" in fixture)
			listApps.mockResolvedValue({
				data: [{ noSignIn: true }],
				pagination: { hasMore: false },
			});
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

const DONE_MESSAGE = "You're ready. Every step of Get started is done.";

/** Every step done but the first question, with a public app as the tool. */
function finishAllButQuestion() {
	getMine.mockResolvedValue({
		welcomeCompleted: true,
		computerStepSkipped: true,
	});
	listWorkspaces.mockResolvedValue({ items: [{ id: "ws-1" }] });
	listApps.mockResolvedValue({
		data: [{ noSignIn: true }],
		pagination: { hasMore: false },
	});
}

async function renderEntry(client: QueryClient) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<SidebarProvider>
					<GetStartedEntry onOpen={() => {}} />
				</SidebarProvider>
			</QueryClientProvider>,
		);
	});
	return {
		host,
		cleanup: async () => {
			await act(async () => root.unmount());
			client.clear();
			host.remove();
		},
	};
}

it("says every step is done once, when the last open step is finished", async () => {
	finishAllButQuestion();
	const client = new QueryClient();
	const { host, cleanup } = await renderEntry(client);
	try {
		await vi.waitFor(() => expect(host.textContent).toContain("3 of 4"));
		hasChats.mockResolvedValue({ hasChats: true });
		await act(() =>
			client.invalidateQueries({ queryKey: osQuery.workspaceUnread.key() }),
		);
		await vi.waitFor(() =>
			expect(host.textContent).not.toContain("Get started"),
		);
		expect(toastSuccess).toHaveBeenCalledTimes(1);
		expect(toastSuccess).toHaveBeenCalledWith(DONE_MESSAGE);
	} finally {
		await cleanup();
	}
});

it("shows no notice when the person hides the list", async () => {
	finishAllButQuestion();
	const client = new QueryClient();
	const { host, cleanup } = await renderEntry(client);
	try {
		await vi.waitFor(() => expect(host.textContent).toContain("3 of 4"));
		getMine.mockResolvedValue({
			welcomeCompleted: true,
			computerStepSkipped: true,
			getStartedHidden: true,
		});
		await act(() =>
			client.invalidateQueries({
				queryKey: userProfileQueryOptions().queryKey,
			}),
		);
		await vi.waitFor(() =>
			expect(host.textContent).not.toContain("Get started"),
		);
		expect(toastSuccess).not.toHaveBeenCalled();
	} finally {
		await cleanup();
	}
});

it("shows no notice for a list that loads finished while installed apps are slow", async () => {
	finishAllButQuestion();
	hasChats.mockResolvedValue({ hasChats: true });
	let releaseApps = () => {};
	listApps.mockImplementation(
		() =>
			new Promise((resolve) => {
				releaseApps = () =>
					resolve({
						data: [{ noSignIn: true }],
						pagination: { hasMore: false },
					});
			}),
	);
	const client = new QueryClient();
	const { host, cleanup } = await renderEntry(client);
	try {
		await vi.waitFor(() => expect(listApps).toHaveBeenCalled());
		expect(host.textContent).not.toContain("Get started");
		await act(async () => releaseApps());
		await vi.waitFor(() => expect(client.isFetching()).toBe(0));
		expect(host.textContent).not.toContain("Get started");
		expect(toastSuccess).not.toHaveBeenCalled();
	} finally {
		await cleanup();
	}
});
