import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@/components/kumo/toast", () => ({ toast: toasts }));

const organizations = vi.hoisted(() => ({
	listMcpAuthorizations: vi.fn(),
	listMcpSignIns: vi.fn(),
	listAllMine: vi.fn(),
	disableMcpAuthorization: vi.fn(),
	revokeMcpSignIn: vi.fn(),
}));
const poppyAgent = vi.hoisted(() => ({
	listConnected: vi.fn(),
	disconnect: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { organizations, poppyAgent } }));
vi.mock("@/lib/use-os-identity", () => ({
	useOsIdentity: () => ({ email: "person@example.com" }),
}));
vi.mock("./account-frame", () => ({
	AccountFrame: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
import { McpAuthorizationsPage } from "./mcp-authorizations-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick++)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

function button(name: string) {
	const match = [...document.body.querySelectorAll("button")].find(
		(element) =>
			element.getAttribute("aria-label") === name ||
			element.textContent?.trim() === name,
	);
	if (!match) throw new Error(`No button named ${name}`);
	return match;
}

async function click(name: string) {
	await act(async () => button(name).click());
	await flush();
}

const application = {
	mcpServerId: "server-1",
	clientId: "client-1",
	clientName: "ChatGPT",
	revision: 1,
	status: "active",
	providerStatus: "present",
	selectedTenantIds: [],
	approvedScopes: [],
	updatedAt: "2026-12-01T00:00:00.000Z",
};

const signIn = {
	mcpServerId: "server-1",
	clientId: "client-2",
	clientName: "Claude Code",
	revision: 1,
	device: "app",
	serverSlug: null,
	lastUsedAt: null,
	selectedTenantIds: [],
};

beforeEach(() => {
	vi.clearAllMocks();
	organizations.listAllMine.mockResolvedValue({ data: [] });
	organizations.listMcpAuthorizations.mockResolvedValue({
		items: [application],
		hasMore: false,
	});
	organizations.listMcpSignIns.mockResolvedValue({
		items: [signIn],
		hasMore: false,
		capWarning: false,
	});
	organizations.disableMcpAuthorization.mockResolvedValue({});
	organizations.revokeMcpSignIn.mockResolvedValue({});
	poppyAgent.listConnected.mockResolvedValue({ items: [] });
	poppyAgent.disconnect.mockResolvedValue({ disconnected: true });
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

async function renderPage() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<McpAuthorizationsPage />
			</QueryClientProvider>,
		),
	);
	await flush();
}

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

describe("McpAuthorizationsPage", () => {
	it("returns to the first page when disabling the last app on page two", async () => {
		const lastApp = {
			...application,
			clientId: "client-3",
			clientName: "Last app",
			revision: 7,
		};
		organizations.listMcpAuthorizations.mockImplementation(
			async ({ offset, limit }) => {
				const disabled =
					organizations.disableMcpAuthorization.mock.calls.length > 0;
				if (offset === 0) return { items: [application], hasMore: !disabled };
				return {
					items: offset === limit && !disabled ? [lastApp] : [],
					hasMore: false,
				};
			},
		);

		await renderPage();
		await click("Next");
		await click("Disable Tedix access for Last app");
		expect(organizations.disableMcpAuthorization).not.toHaveBeenCalled();
		await click("Disable access");

		expect(
			organizations.disableMcpAuthorization,
		).toHaveBeenCalledExactlyOnceWith({
			mcpServerId: lastApp.mcpServerId,
			clientId: lastApp.clientId,
			expectedRevision: lastApp.revision,
		});
		expect(toasts.success).toHaveBeenCalledWith(
			expect.stringContaining(lastApp.clientName),
		);
		expect(container.textContent).toContain("ChatGPT");
	});

	it("ends only the confirmed sign-in and names the agent", async () => {
		await renderPage();
		await click("End this Claude Code sign-in");
		expect(organizations.revokeMcpSignIn).not.toHaveBeenCalled();
		await click("End sign-in");
		expect(organizations.revokeMcpSignIn).toHaveBeenCalledExactlyOnceWith({
			mcpServerId: signIn.mcpServerId,
			clientId: signIn.clientId,
			revision: signIn.revision,
		});
		expect(organizations.disableMcpAuthorization).not.toHaveBeenCalled();
		expect(toasts.success).toHaveBeenCalledWith(
			expect.stringContaining(signIn.clientName),
		);
	});

	it("disconnects only the confirmed personal agent", async () => {
		const agent = {
			organizationId: "org-1",
			organizationName: "Example Shop",
			clientId: "https://agent.example/client.json",
			clientName: "Helper",
			domain: "agent.example",
			permissions: ["Read your orders"],
			lastUsedAt: "2026-12-01T00:00:00.000Z",
		};
		poppyAgent.listConnected.mockImplementation(async () => ({
			items: poppyAgent.disconnect.mock.calls.length ? [] : [agent],
		}));
		await renderPage();
		expect(container.textContent).toContain("agent.example · Example Shop");
		expect(container.textContent).toContain("Read your orders");
		await click("Disconnect Helper from Example Shop");
		expect(poppyAgent.disconnect).not.toHaveBeenCalled();
		await click("Disconnect agent");
		expect(poppyAgent.disconnect).toHaveBeenCalledExactlyOnceWith({
			organizationId: agent.organizationId,
			clientId: agent.clientId,
		});
		expect(container.textContent).toContain(
			"No personal agents are connected.",
		);
	});

	it("shows later sign-ins and lets you return to the first page", async () => {
		const signIns = [
			...Array.from({ length: 100 }, (_, index) => ({
				...signIn,
				clientId: `claude-${index}`,
			})),
			{ ...signIn, clientId: "codex", clientName: "Codex" },
		];
		organizations.listMcpSignIns.mockImplementation(
			async ({ limit, offset }) => ({
				items: signIns.slice(offset, offset + limit),
				hasMore: offset + limit < signIns.length,
				capWarning: false,
			}),
		);
		await renderPage();

		expect(button("Previous").disabled).toBe(true);
		expect(container.textContent).toContain("Claude Code");
		await click("Next");
		expect(container.textContent).toContain("Codex");
		expect(container.textContent).not.toContain("Claude Code");
		expect(button("Next").disabled).toBe(true);
		expect(container.textContent).toContain("ChatGPT");

		await click("Previous");
		expect(container.textContent).toContain("Claude Code");
		expect(container.textContent).not.toContain("Codex");
	});
});
