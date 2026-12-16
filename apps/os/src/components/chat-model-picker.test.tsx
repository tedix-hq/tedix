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
			ref: "aws-bedrock/us.anthropic.claude-a",
			provider: "aws-bedrock" as const,
			modelId: "us.anthropic.claude-a",
			label: "Claude A",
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
			[...document.querySelectorAll('[role="menuitemradio"]')].map(
				(row) => row.textContent,
			);
		expect(rows()).toHaveLength(3);
		expect(rows()[0]).toContain("200K context");
		expect(rows()[0]).toContain("$3 in / $15 out per 1M tokens");
		expect(rows()[1]).not.toContain("context");
		expect(rows()[2]).toContain("128K context · $3 in / $15 out per 1M tokens");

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
		expect(rows()).toEqual(["GPT B"]);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("puts unavailable models under their own heading only when there are some", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const usable = [{ ref: "openai/a", modelId: "a", label: "Usable A" }];
	const blocked = [
		{
			ref: "openai/b",
			modelId: "b",
			label: "Blocked B",
			reason: "Over its spend limit",
		},
	];
	const render = (unavailable: typeof blocked) =>
		act(async () =>
			root.render(
				<ChatModelPicker
					models={usable}
					choices={usable}
					unavailable={unavailable}
					selectedRef={null}
					onSelect={vi.fn()}
				/>,
			),
		);
	try {
		await render(blocked);
		await act(async () => host.querySelector("button")!.click());
		const label = [...document.querySelectorAll('[role="presentation"], div')]
			.filter((el) => el.children.length === 0)
			.find((el) => el.textContent === "Unavailable");
		const row = document.querySelector('[role="menuitemradio"][title="b"]')!;
		expect(label).toBeTruthy();
		expect(
			label!.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();

		await render([]);
		expect(document.body.textContent).not.toMatch(/(^|[^(])Unavailable/);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
