import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ChatModelPicker } from "./chat-model-picker";

it("shows organization names and notes while selecting by the original ref", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const models = [
		{ ref: "azure-openai/sample", modelId: "sample", label: "Sample" },
		{
			ref: "azure-openai/sample-fast",
			modelId: "sample-fast",
			label: "Sample Fast",
			presentation: {
				displayName: "Quick answers",
				note: "For short questions",
			},
		},
	];
	const onSelect = vi.fn();
	try {
		await act(async () =>
			root.render(
				<ChatModelPicker
					models={models}
					choices={models}
					selectedRef={models[0]!.ref}
					onSelect={onSelect}
				/>,
			),
		);
		const trigger = host.querySelector("button")!;
		await act(async () => trigger.click());
		const renamed = document.querySelector<HTMLElement>(
			'[role="menuitemradio"][title="sample-fast"]',
		);
		expect(renamed?.textContent).toContain("Quick answers");
		expect(renamed?.textContent).toContain("For short questions");
		await act(async () => renamed?.click());
		expect(onSelect).toHaveBeenCalledWith("azure-openai/sample-fast");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
