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

it("does not call an account without a needed permission connected", () => {
	const account = (state: "connected" | "not_configured") =>
		({
			accountState: "present",
			connection: { status: "connected" },
			capabilities: [{ verified: true, state, requiredScopes: ["drive.file"] }],
		}) as ConnectionInventoryRow;

	expect(appAccountFact([], [account("not_configured")])).toMatchObject({
		value: "Connected · Limited access",
		hint: expect.stringContaining("permissions"),
	});
	expect(appAccountFact([], [account("connected")]).hint).toBeUndefined();
});
