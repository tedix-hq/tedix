import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ChatModelPicker } from "./chat-model-picker";

it("rejects an unavailable choice and selects a renamed model by its original ref", async () => {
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
					unavailable={[
						{
							ref: "openai/blocked",
							modelId: "blocked",
							label: "Blocked",
							reason: "Over its spend limit",
						},
					]}
					selectedRef={models[0]!.ref}
					onSelect={onSelect}
				/>,
			),
		);
		const trigger = host.querySelector("button")!;
		await act(async () => trigger.click());
		const blocked = document.querySelector<HTMLElement>(
			'[role="menuitemradio"][title^="blocked"]',
		)!;
		await act(async () => blocked.click());
		expect(onSelect).not.toHaveBeenCalled();
		const renamed = document.querySelector<HTMLElement>(
			'[role="menuitemradio"][title^="sample-fast"]',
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

it("filters rows by typed text and shows the price where known", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const models = [
		{
			ref: "aws-bedrock/us.anthropic.claude-a",
			provider: "aws-bedrock" as const,
			modelId: "us.anthropic.claude-a",
			label: "Claude A",
			payer: "tenant" as const,
		},
		{
			ref: "openai/gpt-b",
			provider: "openai" as const,
			modelId: "gpt-b",
			label: "GPT B",
		},
		{
			ref: "gateway/team/anthropic.claude-a",
			provider: "gateway" as const,
			modelId: "team/anthropic.claude-a",
			modelsDev: {
				provider: "aws-bedrock" as const,
				modelId: "anthropic.claude-a",
			},
			label: "Team chat",
			contextTokens: 128_000,
			gatewayPrice: { inputUsdPerMillion: 0, outputUsdPerMillion: 2 },
		},
	];
	const catalog = [
		{
			provider: "aws-bedrock" as const,
			modelId: "anthropic.claude-a",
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
			[...document.querySelectorAll("[data-chat-model-menu] [title]")]
				.filter((row) => row.matches('[role="menuitemradio"]'))
				.map((row) => row.textContent);
		// The row names how a price compares; its title gives the price in full.
		const price = (name: string) =>
			[...document.querySelectorAll('[role="menuitemradio"]')]
				.find((row) => row.textContent?.includes(name))
				?.getAttribute("title");
		expect(price("Claude A")).toContain("Provider’s price: $3 in / $15 out");
		expect(price("Team chat")).toContain("$3 in / $15 out");

		const input = document.querySelector<HTMLInputElement>(
			'input[aria-label="Search models"]',
		)!;
		await act(async () => {
			const set = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!;
			set.call(input, "gpt openai");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(rows()).toHaveLength(1);
		expect(rows()[0]).toContain("GPT B");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
