import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ProviderOpenCodeImportDialog } from "./provider-opencode-import-dialog";

it("previews the listed models and saves only the key entered in the dialog", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const save = vi.fn(async () => {});
	const button = (label: string) =>
		[...document.querySelectorAll("button")].find(
			(item) => item.textContent?.trim() === label,
		)!;
	const enter = async (
		field: HTMLInputElement | HTMLTextAreaElement,
		value: string,
	) => {
		await act(async () => {
			const prototype =
				field instanceof HTMLInputElement
					? HTMLInputElement.prototype
					: HTMLTextAreaElement.prototype;
			Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
				field,
				value,
			);
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
	};
	const models = {
		"openai/gpt-5-mini": {
			limit: { context: 400_000, output: 128_000 },
			cost: { input: 0.25, output: 2 },
		},
		"anthropic/claude-sonnet-4": {},
	};
	try {
		await act(async () =>
			root.render(
				<ProviderOpenCodeImportDialog
					open
					onOpenChange={vi.fn()}
					existingIds={[]}
					onSave={save}
				/>,
			),
		);
		await enter(
			document.querySelector("textarea")!,
			JSON.stringify({
				provider: {
					openrouter: {
						options: {
							baseURL: "https://openrouter.ai/api/v1",
							apiKey: "{env:OPENROUTER_API_KEY}",
						},
						models,
					},
				},
			}),
		);
		await act(async () => button("Preview gateways").click());
		expect(document.body.textContent).toContain("anthropic/claude-sonnet-4");
		expect(document.body.textContent).toContain("400,000 context tokens");
		expect(document.querySelector("textarea")).toBeNull();
		expect(save).not.toHaveBeenCalled();
		expect(button("Import gateways").disabled).toBe(true);

		const key = document.querySelector<HTMLInputElement>(
			'input[type="password"]',
		)!;
		expect(key.value).toBe("");
		await enter(key, "entered-test-key");
		await act(async () => button("Import gateways").click());
		expect(save).toHaveBeenCalledExactlyOnceWith([
			{
				name: "OpenRouter",
				baseUrl: "https://openrouter.ai/api/v1",
				models,
				key: "entered-test-key",
			},
		]);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
