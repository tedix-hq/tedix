import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AppListItem } from "@tedix/api-contract/schemas/app";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { UserConnection } from "@tedix/api-contract/schemas/connections";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { startOauthConnect } from "@/lib/connections-actions";
import { osApi } from "@/lib/api";
import { connectionProvidersQueryOptions } from "@/lib/query-options/connections";
import type { InstalledAppRow } from "@/hooks/use-installed-apps";
import { mcpEndpointUrl } from "./app-widget-preview";
import { AppsPage } from "./apps-page";
import {
	accountsAppUses,
	accountToConnect,
	appConnectionStatus,
	appMcpHost,
	appNeedsSetup,
	appRecovery,
	filterInstalledApps,
	visibleInstalledApps,
} from "./apps-page-model";

const installed = vi.hoisted(() => ({ rows: [] as InstalledAppRow[] }));
vi.mock("@/hooks/use-installed-apps", () => ({
	useInstalledApps: () => ({
		apps: { data: [], isPending: false },
		eligibility: {},
		eligibilityByAppId: {},
		installedApps: installed.rows.map((row) => row.app),
		appRows: installed.rows,
	}),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		connections: {
			getConnectionsOverview: async () => ({ rows: [], total: 0 }),
			getUserConnections: vi.fn(),
			listProviders: vi.fn(),
		},
	},
}));

vi.mock("@/lib/connections-actions", () => ({
	startOauthConnect: vi.fn(),
}));

vi.mock("@/lib/connections-permissions", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/connections-permissions")>()),
	useCanManageConnections: () => false,
	useCanManagePersonalConnections: () => true,
}));

it("shows the OpenAPI install once without hiding unrelated apps of the same name", () => {
	const source = { id: "source", name: "Pet API" } as AppListItem;
	const installed = {
		...source,
		id: "proxy",
		openApiToolSourceAppId: source.id,
	};
	const unrelated = { ...source, id: "unrelated" };
	expect(visibleInstalledApps([source, installed, unrelated])).toEqual([
		installed,
		unrelated,
	]);
	expect(visibleInstalledApps([source, unrelated])).toEqual([
		source,
		unrelated,
	]);
});

it("routes recovery to the affected account unless the app itself is off", () => {
	const row = {
		scope: "user",
		recordedState: "expired",
		connectionInstanceId: "named",
		provider: { appId: "example", connectionType: "oauth" },
	} as ConnectionInventoryRow;
	const app = { id: "app-id", visibility: "private" } as const;
	expect(appRecovery(app, [row])).toMatchObject({
		href: "/account/connections?connect=example&connectionInstanceId=named",
		label: "Reconnect",
	});
	expect(
		appRecovery(app, [
			{
				...row,
				scope: "tenant",
				recordedState: "missing",
				provider: { ...row.provider, connectionType: "api_key" },
			},
		]),
	).toMatchObject({
		href: "/admin/connections?connect=example&connectionInstanceId=named",
		label: "Add API key",
	});
	const refused = {
		...row,
		recordedState: undefined,
		refusedAt: "2026-12-01T00:00:00.000Z",
		hasStoredGrant: true,
		provider: { ...row.provider, connectionType: "api_key" },
	} as ConnectionInventoryRow;
	expect(appRecovery(app, [refused])).toMatchObject({
		href: "/account/connections?connect=example&connectionInstanceId=named",
		label: "Replace API key",
	});
	// An account that lacks a permission can be fixed, unless another has it all.
	const limited = {
		...row,
		recordedState: undefined,
		hasStoredGrant: true,
		limitedAccess: true,
	} as ConnectionInventoryRow;
	expect(appRecovery(app, [limited])).toMatchObject({
		href: "/account/connections?connect=example&connectionInstanceId=named",
		label: "Reconnect",
	});
	expect(
		appRecovery(app, [limited, { ...limited, limitedAccess: undefined }]),
	).toBeNull();
	expect(appRecovery({ ...app, visibility: "disabled" }, [row])?.href).toBe(
		"/apps/app-id/settings",
	);
});

it.each([
	[
		"example.localhost",
		null,
		`calendar.localhost:${process.env.TEDIX_LOCAL_MCP_PORT || "3000"}`,
		"http",
	],
	["example.os.tedix.tech", null, "calendar.mcp.tedix.tech"],
	["example.os.tedix.dev", null, "calendar.mcp.tedix.dev"],
	["example.os.tedix.dev", "mcp.example.com", "mcp.example.com"],
])(
	"on %s with custom domain %s, shows and searches %s",
	(hostname, customMcpDomain, address, protocol = "https") => {
		const app: AppListItem = {
			id: "8cdf6652-0ab1-47be-8c45-6e3b7c700d31",
			name: "Calendar",
			slug: "calendar",
			domain: null,
			description: null,
			logoUrl: null,
			visibility: null,
			discoveryStatus: null,
			customMcpDomain,
			appStoreStatus: null,
			createdAt: null,
			updatedAt: null,
		};
		vi.stubGlobal("window", { location: { hostname } });
		try {
			expect(appMcpHost(app)).toBe(address);
			expect(mcpEndpointUrl(app)).toBe(`${protocol}://${address}/mcp`);
			expect(filterInstalledApps([app], address)).toEqual([app]);
		} finally {
			vi.unstubAllGlobals();
		}
	},
);

it.each([
	[{ hasStoredGrant: true }, "Connected", false],
	[
		{ hasStoredGrant: true, limitedAccess: true },
		"Connected · Limited access",
		false,
	],
	[{ hasStoredGrant: false }, "Needs setup", true],
	[{ hasStoredGrant: true, recordedState: "expired" }, "Needs setup", true],
	[{ recordedState: "missing" }, "Needs setup", true],
	[{}, "Not checked", false],
])("shows an account recorded as %o as %s", (recorded, label, connect) => {
	// The recorded list never says whether an account works now.
	const rows = [
		{ scope: "user", accountState: "unknown", connection: null, ...recorded },
	] as ConnectionInventoryRow[];
	expect(appConnectionStatus(rows, true).label).toBe(label);
	expect(accountToConnect(rows)).toBe(connect ? rows[0] : undefined);
});

it.each([
	["tenant", "connected", "missing", "Connected", undefined],
	["tenant", "missing", "connected", "Needs setup", "tenant"],
	["user", "missing", "connected", "Connected", undefined],
	["user", "connected", "missing", "Needs setup", "user"],
	["hybrid", "connected", "missing", "Connected", undefined],
	["hybrid", "missing", "connected", "Connected", undefined],
	["hybrid", "missing", "missing", "Needs setup", "user"],
])(
	"judges an app that uses the %s account with shared %s and personal %s",
	(accountScope, shared, personal, label, connect) => {
		const row = (scope: string, state: string) => ({
			scope,
			provider: { appId: "example", supportedScopes: ["tenant", "user"] },
			hasStoredGrant: state === "connected",
			references: [
				{ appId: "app-1", appSlug: "example", accountScopes: [accountScope] },
			],
		});
		const accounts = accountsAppUses(
			[
				row("tenant", shared),
				row("user", personal),
			] as unknown as ConnectionInventoryRow[],
			{ id: "app-1" },
		);
		expect(appConnectionStatus(accounts, true).label).toBe(label);
		expect(accountToConnect(accounts)?.scope).toBe(connect);
	},
);

it("explains a turned-off app without calling it unfinished setup", () => {
	const missing = {
		scope: "user",
		recordedState: "missing",
		provider: { appId: "example", connectionType: "oauth" },
	} as ConnectionInventoryRow;
	const row = (name: string, visibility: AppListItem["visibility"]) => {
		const app = { id: name, slug: name, name, visibility } as AppListItem;
		return {
			app,
			connection: appConnectionStatus([missing], true),
			recovery: appRecovery(app, [missing]),
			needsSetup: appNeedsSetup(app, [missing]),
		} as InstalledAppRow;
	};
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const render = (rows: InstalledAppRow[]) => {
		installed.rows = rows;
		const root = createRoot(host);
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<AppsPage search={{ q: "" }} onSearchChange={() => {}} />
				</QueryClientProvider>,
			),
		);
		return root;
	};
	const off = row("Off app", "disabled");
	let root = render([off]);
	try {
		expect(host.textContent).toContain("This app is turned off.");
		expect(host.querySelector('a[href="/apps/Off app/settings"]')).toBeTruthy();
		expect(host.textContent).not.toContain(
			"Connect an account to finish setup.",
		);
		expect(host.textContent).toContain("Needs setup0");
		act(() => root.unmount());

		root = render([off, row("New app", "private")]);
		expect(host.textContent).toContain("Connect an account to finish setup.");
		expect(host.textContent).toContain("Needs setup1");
		const list = host.querySelector("table")!.textContent!;
		expect(list.indexOf("New app")).toBeLessThan(list.indexOf("Off app"));
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
		installed.rows = [];
	}
});

it("checks accounts only when asked, and re-enables Reconnect when OAuth rejects", async () => {
	const checkAccounts = vi.spyOn(osApi.connections, "getUserConnections");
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
	checkAccounts.mockResolvedValue({ data: [connection] });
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
		const button = (label: string) =>
			[...host.querySelectorAll("button")].find(
				(button) => button.textContent === label,
			)!;
		expect(checkAccounts).not.toHaveBeenCalled();
		await act(async () => button("Check accounts").click());
		await vi.waitFor(() => expect(button("Reconnect")).toBeDefined());
		const panel = host.querySelector("[data-connections-panel]")!;
		const reconnect = button("Reconnect");

		act(() => reconnect.click());
		expect(startOauthConnect).toHaveBeenCalledOnce();
		expect(reconnect.disabled).toBe(true);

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
