import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { getConnectionsOverview, getUserConnections } = vi.hoisted(() => ({
	getConnectionsOverview: vi.fn(),
	getUserConnections: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		connections: { getConnectionsOverview, getUserConnections },
		members: { listMembers: async () => ({ data: [] }) },
		kernelRuntime: { listConversations: async () => ({ conversations: [] }) },
		osWorkspaces: { workspaces: { list: async () => ({ items: [] }) } },
		userProfile: { getMine: async () => ({ welcomeCompleted: true }) },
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

import { GetStartedChecklist } from "./get-started";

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
				const step = [...document.querySelectorAll("li")].find((item) =>
					item.textContent?.includes("Connect your tools"),
				);
				expect(
					step?.querySelector("[aria-label]")?.getAttribute("aria-label"),
				).toBe(done ? "Done" : "Not done yet");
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
