import {
	ConnectionInventoryRowSchema,
	type ConnectionInventoryRow,
} from "@tedix/api-contract/schemas/connection-inventory";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ConnectionsStatusSummary } from "./connections-status-summary";
import { AccountList } from "./account-list";
import { groupAccounts } from "./account-list-model";

function calendarAccount() {
	return ConnectionInventoryRowSchema.parse({
		provider: {
			appId: "calendar",
			name: "Calendar",
			description: null,
			enabled: true,
			availableScopes: [],
			logoUrl: null,
			connectionType: "oauth",
			registrationMode: "pre_registered",
			tokenScope: "tenant",
			supportedScopes: ["tenant"],
			recommendedScope: "tenant",
			accountMode: "single",
			availableAccountModes: ["single"],
		},
		scope: "tenant",
		accountState: "missing",
		accountLabel: null,
		connection: null,
		references: [],
		referencesComplete: true,
		access: "not_evaluated",
		health: "not_checked",
	});
}
it("offers the manageable account even when the first expired account is read-only", async () => {
	const shared: ConnectionInventoryRow = {
		...calendarAccount(),
		accountState: "expired",
	};
	const personal: ConnectionInventoryRow = {
		...shared,
		scope: "user",
		provider: {
			...shared.provider,
			name: "Mail",
			appId: "mail",
			tokenScope: "user",
			supportedScopes: ["user"],
			recommendedScope: "user",
		},
	};
	const container = document.createElement("div");
	const root = createRoot(container);
	const onFix = vi.fn();
	const render = (allowed: boolean) =>
		act(async () =>
			root.render(
				<ConnectionsStatusSummary
					rows={[shared, personal]}
					checking={false}
					canManage={(row) => allowed && row.scope === "user"}
					onFix={onFix}
				/>,
			),
		);
	try {
		await render(true);
		const button = container.querySelector("button");
		expect(button?.textContent).toContain("Mail");
		button?.click();
		expect(onFix).toHaveBeenCalledWith(personal, "reconnect");
		await render(false);
		expect(container.querySelector("button")).toBeNull();
	} finally {
		await act(async () => root.unmount());
	}
});

it("lets people close and reopen Available to connect with no connected accounts", async () => {
	const availableAccount = calendarAccount();
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const noop = () => {};
	const render = (
		groups = groupAccounts([availableAccount]),
		availableOpen = false,
		isChecking = false,
	) =>
		act(async () =>
			root.render(
				<AccountList
					owner="personal"
					groups={groups}
					availableOpen={availableOpen}
					isChecking={isChecking}
					onCheck={noop}
					canManage={() => true}
					deniedReason={() => ""}
					canAdd={() => false}
					canBind={false}
					isConnecting={false}
					isDisconnecting={false}
					isBinding={false}
					onConnect={noop}
					onReconnect={noop}
					onDisconnect={noop}
					onRename={noop}
					onAdd={noop}
					onBind={noop}
					serviceHealth={{}}
					onCheckService={noop}
				/>,
			),
		);

	try {
		const references: ConnectionInventoryRow["references"] = [
			{ appId: "planner", appSlug: "planner", source: "app" },
		];
		await render(
			groupAccounts([
				{ ...availableAccount, accountState: "unknown", references },
			]),
			false,
			true,
		);
		expect(
			container.querySelector('[aria-label="Status not verified"]')
				?.textContent,
		).toContain("Checking…");
		expect(container.textContent).not.toContain("Connected accounts");
		for (const selector of [
			"tr:has([data-account-row])",
			"li[data-account-row]",
		]) {
			const row = container.querySelector(selector);
			expect(row?.textContent).toContain("1 compatible app");
			expect(row?.textContent).not.toContain("Used by");
			expect(
				row
					?.querySelector("[aria-description]")
					?.getAttribute("aria-description"),
			).toContain("1 compatible app");
		}

		const signedIn: ConnectionInventoryRow = {
			...availableAccount,
			accountState: "present",
			connection: {
				appId: "calendar",
				providerName: "Calendar",
				status: "connected",
				connectedAt: null,
				tokenExpiresAt: null,
				scopes: [],
				tokenScope: "tenant",
			},
			references,
		};
		await render(groupAccounts([signedIn]));
		for (const selector of [
			"tr:has([data-account-row])",
			"li[data-account-row]",
		]) {
			expect(container.querySelector(selector)?.textContent).toContain(
				"Used by 1 app",
			);
		}

		const savedKey: ConnectionInventoryRow = {
			...signedIn,
			provider: { ...signedIn.provider, connectionType: "api_key" },
		};
		await render(groupAccounts([savedKey]));
		for (const selector of [
			"tr:has([data-account-row])",
			"li[data-account-row]",
		]) {
			expect(container.querySelector(selector)?.textContent).toContain(
				"Key saved",
			);
		}
		expect(container.textContent).not.toContain("Connected accounts");
		expect(
			groupAccounts([{ ...savedKey, refusedAt: "2026-01-01" }])[0]?.status
				.label,
		).toBe("Provider refused the key");
		expect(
			groupAccounts([{ ...savedKey, accountEmail: "user@example.com" }])[0]
				?.status.label,
		).toBe("Connected");

		await render();
		expect(container.textContent).not.toContain("Status not verified");
		expect(container.textContent).not.toContain("Connected accounts");
		expect(
			container.querySelector('[aria-label="Available to connect"]')
				?.textContent,
		).toContain("Calendar");
		const trigger = container.querySelector<HTMLButtonElement>(
			'[aria-label="Available to connect"] button[aria-expanded]',
		);
		expect(trigger?.getAttribute("aria-expanded")).toBe("true");
		await act(async () => trigger?.click());
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");
		await vi.waitFor(() => {
			expect(
				container.querySelector('[data-account-group="calendar"]'),
			).toBeNull();
		});
		await act(async () => trigger?.click());
		expect(trigger?.getAttribute("aria-expanded")).toBe("true");
		expect(
			container.querySelector('[data-account-group="calendar"]'),
		).not.toBeNull();

		const mixedGroups = groupAccounts([
			availableAccount,
			{
				...availableAccount,
				provider: { ...availableAccount.provider, appId: "mail", name: "Mail" },
				accountState: "unknown",
			},
		]);
		await render(mixedGroups);
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");
		await render(mixedGroups, true);
		expect(trigger?.getAttribute("aria-expanded")).toBe("true");
		await act(async () => trigger?.click());
		await render(mixedGroups, true);
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
});
