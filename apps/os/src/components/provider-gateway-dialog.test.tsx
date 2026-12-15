import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ProviderGatewayDialog } from "./provider-gateway-dialog";

it("refuses a gateway address that carries a key before any secret is written", async () => {
	const onSave = vi.fn();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const type = async (label: string, value: string) => {
		const input = document.querySelector<HTMLInputElement>(
			`input[aria-label="${label}"]`,
		)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	};
	try {
		await act(async () =>
			root.render(
				<ProviderGatewayDialog
					open
					onOpenChange={() => {}}
					onSave={onSave}
					onModels={async () => {}}
				/>,
			),
		);
		await type("Name", "Example");
		await type("API key", "example-key");
		for (const address of [
			"https://user:secret@gateway.example.com/v1",
			"https://gateway.example.com/v1?api_key=secret",
			"https://gateway.example.com/v1#secret",
		]) {
			await type("Address", address);
			const form = document.querySelector("form")!;
			await act(async () => form.requestSubmit());
			expect(document.body.textContent).toContain(
				"Use an HTTPS address without credentials, query parameters or a fragment",
			);
		}
		expect(onSave).not.toHaveBeenCalled();
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});
