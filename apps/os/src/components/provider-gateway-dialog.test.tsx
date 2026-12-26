import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ProviderGatewayDialog } from "./provider-gateway-dialog";

it("refuses a keyed or blocked address or reserved or extra headers before any secret is written", async () => {
	const onSave = vi.fn();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const type = async (label: string, value: string) => {
		const input = document.querySelector<
			HTMLInputElement | HTMLTextAreaElement
		>(`[aria-label="${label}"]`)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				Object.getPrototypeOf(input),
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
		for (const [address, message] of [
			[
				"https://user:secret@gateway.example.com/v1",
				"Use an HTTPS address without credentials, query parameters or a fragment",
			],
			[
				"https://gateway.example.com/v1?api_key=secret",
				"Use an HTTPS address without credentials, query parameters or a fragment",
			],
			[
				"https://gateway.example.com/v1#secret",
				"Use an HTTPS address without credentials, query parameters or a fragment",
			],
			["https://10.0.0.1/v1", "IP literal hosts are not allowed"],
			["https://foo.internal/v1", "Local-style hostnames are not allowed"],
		] as const) {
			await type("Address", address);
			const form = document.querySelector("form")!;
			await act(async () => form.requestSubmit());
			expect(document.body.textContent, address).toContain(message);
		}
		await type("Address", "https://gateway.example.com/v1");
		for (const [headers, message] of [
			["Authorization: x", "Authorization is set by Tedix"],
			["cf-aig-foo: x", "cf-aig-foo is set by Tedix"],
			[
				Array.from({ length: 11 }, (_, i) => `X-H${i}: x`).join("\n"),
				"Add at most 10 headers",
			],
		] as const) {
			await type("Extra headers", headers);
			const form = document.querySelector("form")!;
			await act(async () => form.requestSubmit());
			expect(document.body.textContent).toContain(message);
		}
		expect(onSave).not.toHaveBeenCalled();
		// A refused test keeps the form, so the details can be corrected.
		await type("Extra headers", "");
		onSave.mockResolvedValue({
			id: "gateway/example",
			test: { models: ["m-1"], call: { ok: false, model: null, error: "No" } },
		});
		await act(async () => document.querySelector("form")!.requestSubmit());
		expect(onSave).toHaveBeenCalledOnce();
		expect(document.querySelector("form")).not.toBeNull();
		expect(document.body.textContent).toContain("The gateway lists m-1.");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});
