import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ApiKeyConnectDialog } from "./connections-api-key-dialog";

const provider: ConnectionProvider = {
	appId: "example",
	name: "Example",
	description: null,
	enabled: true,
	availableScopes: [],
	logoUrl: null,
	connectionType: "api_key",
	registrationMode: null,
	tokenScope: "tenant",
	supportedScopes: ["tenant"],
	recommendedScope: "tenant",
	accountMode: "single",
	availableAccountModes: ["single"],
	referencedByOrg: false,
	credentialProfile: {
		inputFields: [
			{ name: "account", label: "Account", type: "text", required: true },
			{ name: "secret", label: "Secret", type: "password", required: true },
		],
	},
};

it("trims structured credential fields before saving", async () => {
	const onSave = vi.fn();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<ApiKeyConnectDialog
					provider={provider}
					isPending={false}
					onCancel={() => {}}
					onSave={onSave}
				/>,
			),
		);
		const form = document.querySelector("form")!;
		const setInputValue = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!;
		await act(async () => {
			const account = form.querySelector('input[type="text"]')!;
			setInputValue.call(account, "  example account ");
			account.dispatchEvent(new Event("input", { bubbles: true }));
			const secret = form.querySelector('input[type="password"]')!;
			setInputValue.call(secret, " example-secret  ");
			secret.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const saveButton = form.querySelector<HTMLButtonElement>(
			'button[type="submit"]',
		)!;
		await act(async () => saveButton.click());
		expect(onSave).toHaveBeenCalledExactlyOnceWith({
			credentialFields: {
				account: "example account",
				secret: "example-secret",
			},
		});
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});
