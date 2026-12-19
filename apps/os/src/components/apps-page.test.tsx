import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { UserConnection } from "@tedix/api-contract/schemas/connections";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { startOauthConnect } from "@/lib/connections-actions";
import {
	connectionProvidersQueryOptions,
	userConnectionsQueryOptions,
} from "@/lib/query-options/connections";
import { AppsPage } from "./apps-page";

vi.mock("@/hooks/use-installed-apps", () => ({
	useInstalledApps: () => ({
		apps: { data: [], isPending: false },
		eligibility: {},
		installedApps: [],
		appRows: [],
	}),
}));

vi.mock("@/lib/connections-actions", () => ({
	startOauthConnect: vi.fn(),
}));

vi.mock("@/lib/connections-permissions", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/connections-permissions")>()),
	useCanManageConnections: () => false,
	useCanManagePersonalOauthConnections: () => true,
}));

it("shows an inline error and re-enables Reconnect when OAuth rejects", async () => {
	const oauth = Promise.withResolvers<void>();
	vi.mocked(startOauthConnect).mockReturnValueOnce(oauth.promise);
	const client = new QueryClient();
	const connection: UserConnection = {
		appId: "example-calendar",
		providerName: "Example Calendar",
		status: "reconnect_needed",
		connectedAt: null,
		tokenExpiresAt: null,
		scopes: [],
		tokenScope: "user",
	};
	client.setQueryData(userConnectionsQueryOptions().queryKey, {
		data: [connection],
	});
	client.setQueryData(connectionProvidersQueryOptions().queryKey, {
		data: [
			{
				appId: connection.appId,
				name: connection.providerName,
				description: null,
				enabled: true,
				availableScopes: [],
				logoUrl: null,
				connectionType: "oauth",
				registrationMode: "pre_registered",
				tokenScope: "user",
				supportedScopes: ["user"],
				recommendedScope: "user",
				accountMode: "single",
				availableAccountModes: ["single"],
				referencedByOrg: true,
			},
		],
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<AppsPage search={{ q: "" }} onSearchChange={() => {}} />
				</QueryClientProvider>,
			),
		);
		const panel = host.querySelector("[data-connections-panel]")!;
		const reconnect = [...panel.querySelectorAll("button")].find(
			(button) => button.textContent === "Reconnect",
		)!;

		expect(reconnect.disabled).toBe(false);
		act(() => reconnect.click());
		expect(startOauthConnect).toHaveBeenCalledOnce();
		expect(reconnect.disabled).toBe(true);
		expect(panel.querySelector('[role="alert"]')).toBeNull();

		await act(async () => oauth.reject(new Error("Authorize URL unavailable")));

		expect(panel.querySelector('[role="alert"]')?.textContent).toContain(
			"Authorize URL unavailable",
		);
		expect(reconnect.disabled).toBe(false);
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});
