import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { expect, it } from "vite-plus/test";
import { appAccountFact } from "./app-lifecycle-facts";
import { appConnectionRows } from "./app-lifecycle-panel";

it("keeps direct and aggregate account references through the panel export", () => {
	const app = {
		id: "installed-app",
		slug: "gateway",
		metadata: {
			mcpConfig: {
				authMode: "authenticated" as const,
				capabilities: [],
				enforcePolicies: false,
				aggregateApps: [{ appId: "source-app", slug: " Billing " }],
			},
		},
	};
	const row = (appId: string, appSlug: string): ConnectionInventoryRow =>
		({
			references: [{ appId, appSlug, source: "app" }],
		}) as ConnectionInventoryRow;
	const directId = row(app.id, "previous-slug");
	const directSlug = row("catalog-app", app.slug);
	const aggregate = row("billing-app", " BILLING ");
	const unrelated = row("other-app", "reports");

	expect(
		appConnectionRows(app, [directId, unrelated, aggregate, directSlug]),
	).toEqual([directId, aggregate, directSlug]);
});

const limited = "Connected · Limited access";

it.each([
	["a limited account alone", ["user"], [["user", "limited"]], limited],
	[
		"a complete account alone",
		["user"],
		[["user", "complete"]],
		"Personal account connected",
	],
	[
		"a limited personal account beside a shared one the app does not use",
		["user"],
		[
			["tenant", "complete"],
			["user", "limited"],
		],
		limited,
	],
	[
		"a limited shared account the app does not use",
		["user"],
		[
			["tenant", "limited"],
			["user", "complete"],
		],
		"Personal account connected",
	],
	[
		"one complete account when either kind will do",
		["hybrid"],
		[
			["tenant", "complete"],
			["user", "limited"],
		],
		"Organization account connected",
	],
	[
		"a limited account when both kinds are needed",
		["tenant", "user"],
		[
			["tenant", "complete"],
			["user", "limited"],
		],
		limited,
	],
	[
		"a limited account of a second provider",
		["tenant"],
		[
			["tenant", "complete"],
			["tenant", "limited", "other-provider"],
		],
		limited,
	],
])("judges %s", (_case, accountScopes, accounts, value) => {
	// The app's own accounts, and the same accounts used by an app it includes.
	for (const [appSlug, connectionScope] of [
		["gateway", undefined],
		["billing", undefined],
		["billing", accountScopes.length === 1 ? accountScopes[0] : undefined],
	]) {
		const rows = accounts.map(([scope, access, provider = "provider"]) => ({
			scope,
			provider: { appId: provider, supportedScopes: ["tenant", "user"] },
			accountState: "present",
			connection: { status: "connected" },
			capabilities: [
				{
					verified: true,
					state: access === "limited" ? "not_configured" : "connected",
					requiredScopes: ["drive.file"],
				},
			],
			references: [
				{
					appId: `${appSlug}-app`,
					appSlug,
					// The including app's choice wins over the included app's own.
					accountScopes: connectionScope ? ["tenant", "user"] : accountScopes,
				},
			],
		})) as unknown as ConnectionInventoryRow[];
		const app = {
			id: "gateway-app",
			slug: "gateway",
			metadata: {
				mcpConfig: { aggregateApps: [{ slug: "billing", connectionScope }] },
			},
		} as Parameters<typeof appAccountFact>[0];
		const fact = appAccountFact(app, rows);
		expect(fact.value).toBe(value);
		// A hint is what turns Readiness into "Setup needed".
		expect(Boolean(fact.hint)).toBe(value === limited);
	}
});
