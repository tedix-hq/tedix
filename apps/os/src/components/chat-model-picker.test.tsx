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

it("filters rows by typed text and shows context and price where known", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const models = [
		{
			ref: "anthropic/claude-a",
			provider: "anthropic" as const,
			modelId: "claude-a",
			label: "Claude A",
		},
		{
			ref: "openai/gpt-b",
			provider: "openai" as const,
			modelId: "gpt-b",
			label: "GPT B",
		},
	];
	const catalog = [
		{
			provider: "anthropic" as const,
			modelId: "claude-a",
			name: "Claude A",
			contextTokens: 200_000,
			outputTokens: 8_000,
			imageInput: true,
			reasoning: false,
			toolCall: true,
			fileInput: true,
			reasoningEfforts: [],
			inputUsdPerMillion: 3,
			outputUsdPerMillion: 15,
			cacheReadUsdPerMillion: null,
			cacheWriteUsdPerMillion: null,
		},
	];
	try {
		await act(async () =>
			root.render(
				<ChatModelPicker
					models={models}
					choices={models}
					catalog={catalog}
					selectedRef={null}
					onSelect={vi.fn()}
				/>,
			),
		);
		await act(async () => host.querySelector("button")!.click());
		const rows = () =>
			[...document.querySelectorAll('[role="menuitemradio"]')].map(
				(row) => row.textContent,
			);
		expect(rows()).toHaveLength(2);
		expect(rows()[0]).toContain("200K context");
		expect(rows()[0]).toContain("$3 in / $15 out per 1M tokens");
		expect(rows()[1]).not.toContain("context");

		const input = document.querySelector<HTMLInputElement>(
			'input[aria-label="Search models"]',
		)!;
		await act(async () => {
			const set = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!;
			set.call(input, "gpt");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(rows()).toEqual(["GPT B"]);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
