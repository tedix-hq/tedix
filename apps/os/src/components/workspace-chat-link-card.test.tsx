import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ConnectionLinkCard } from "./workspace-chat-link-card";
const start = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/connections-actions", () => ({ startOauthConnect: start }));
vi.mock("@/lib/connections-permissions", () => ({
	useCanManageConnections: () => false,
	useCanManagePersonalConnections: () => true,
}));
vi.mock("@/lib/query-options/connections", () => ({
	connectionProvidersQueryOptions: () => ({
		queryKey: ["providers"],
		initialData: {
			data: [
				{
					appId: "mail",
					enabled: true,
					registrationMode: "pre_registered",
					connectionType: "oauth",
					supportedScopes: ["user"],
				},
			],
		},
		staleTime: Infinity,
	}),
	connectionsOverviewQueryOptions: () => ({
		queryKey: ["overview"],
		staleTime: Infinity,
		queryFn: async () => ({ rows: [] }),
	}),
}));
vi.mock("@/lib/api", () => ({ osApi: {} }));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {},
}));
vi.mock("@/lib/query-options/workspaces", () => ({
	workspaceResourcesQueryOptions: vi.fn(),
}));
(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("adds multiple checked connections only after the person's click and reports partial success", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const connections = ["mail", "calendar", "crm"].map((id) => ({
		id,
		providerId: id,
		service: id,
		label: id,
		connectionScope: "personal" as const,
		hybrid: true,
		connectedForYou: true,
		access:
			id === "crm"
				? [{ label: "Update contacts", riskTier: "bounded_write" }]
				: [],
	}));
	const add = vi.fn(async () => ({
		added: [{ id: "mail", name: "mail" }],
		failed: [{ id: "crm", message: "The account was disconnected" }],
	}));
	try {
		act(() =>
			root.render(
				<ConnectionLinkCard
					connections={connections}
					reason="To plan the customer follow-up."
					refresh={vi.fn()}
					onAdd={add}
				/>,
			),
		);
		expect(add).not.toHaveBeenCalled();
		expect(host.textContent).toContain(
			"Configured capabilities: Update contacts. Tool approval rules still apply.",
		);
		const checks = host.querySelectorAll<HTMLElement>('input[type="checkbox"]');
		expect(checks.length).toBe(3);
		expect(
			[...checks].every(
				(check) =>
					check.getAttribute("aria-checked") === "true" ||
					(check as HTMLInputElement).checked,
			),
		).toBe(true);
		act(() => checks[1]!.click());
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>("button:not([role=checkbox])")!
				.click(),
		);
		expect(add).toHaveBeenCalledExactlyOnceWith(["mail", "crm"]);
		expect(host.textContent).toContain("Added mail");
		expect(host.textContent).toContain("The account was disconnected");
		expect(host.querySelectorAll('input[type="checkbox"]').length).toBe(2);
	} finally {
		act(() => root.unmount());
		host.remove();
	}
});

it.each([false, true])(
	"keeps sign-in separate from linking the selected account (connected %s)",
	async (connected) => {
		start.mockClear();
		const client = new QueryClient();
		const row = (id: string) => ({
			provider: { appId: "mail" },
			scope: "user",
			connectionInstanceId: id,
			capabilities: [
				{
					id: "read",
					label: "Read mail",
					verified: true,
					state: "not_configured",
					requiredScopes: ["read-" + id],
				},
			],
		});
		client.setQueryData(["overview"], {
			rows: [row("other"), row("requested")],
		});
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const add = vi.fn();
		const refresh = vi.fn();
		try {
			act(() =>
				root.render(
					<QueryClientProvider client={client}>
						<ConnectionLinkCard
							connections={[
								{
									id: "mail",
									providerId: "mail",
									service: "mail",
									label: "mail",
									connectionScope: "personal" as const,
									hybrid: false,
									connectedForYou: connected,
									connectionInstanceId: "requested",
									missingAccess: connected ? ["Read mail"] : undefined,
									access: [],
								},
							]}
							reason="To plan the customer follow-up."
							refresh={refresh}
							onAdd={add}
						/>
					</QueryClientProvider>,
				),
			);
			const check = host.querySelector<HTMLInputElement>(
				'input[type="checkbox"]',
			)!;
			expect(check.checked).toBe(connected);
			expect(check.disabled).toBe(!connected);
			await act(async () =>
				host
					.querySelector<HTMLButtonElement>("button:not([role=checkbox])")!
					.click(),
			);
			expect(start).toHaveBeenCalledWith(
				expect.objectContaining({
					appId: "mail",
					effectiveScope: "user",
					connectionInstanceId: "requested",
					scopes: connected ? ["read-requested"] : undefined,
				}),
			);
			expect(refresh).toHaveBeenCalledOnce();
			expect(add).not.toHaveBeenCalled();
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	},
);
