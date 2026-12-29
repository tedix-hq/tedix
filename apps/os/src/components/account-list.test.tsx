import { ConnectionInventoryRowSchema } from "@tedix/api-contract/schemas/connection-inventory";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AccountList } from "./account-list";
import { groupAccounts } from "./account-list-model";

it("lets people close and reopen Available to connect with no connected accounts", async () => {
	const availableAccount = ConnectionInventoryRowSchema.parse({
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
		await render(
			groupAccounts([{ ...availableAccount, accountState: "unknown" }]),
			false,
			true,
		);
		expect(
			container.querySelector('[aria-label="Status not verified"]')
				?.textContent,
		).toContain("Checking…");
		expect(container.textContent).not.toContain("Connected accounts");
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
