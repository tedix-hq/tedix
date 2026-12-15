import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OrganizationChatModelsSection } from "./organization-chat-models-section";

vi.mock("@/lib/api", () => ({
	osApi: {
		modelCatalog: {
			list: async () => ({
				models: [
					{
						provider: "openai",
						modelId: "example-base",
						label: "Example Base",
					},
					{
						provider: "openai",
						modelId: "example-mini",
						label: "Example Mini",
					},
					{ provider: "anthropic", modelId: "other-mini", label: "Other Mini" },
				].map((model) => ({
					...model,
					ref: `${model.provider}/${model.modelId}`,
					lifecycle: "active",
					selectable: true,
					allowed: true,
				})),
			}),
			listProviderModels: async () => ({ models: [] }),
		},
	},
}));

it("filters chat model rows by search and provider without changing their order controls", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const rows = () =>
		Array.from(host.querySelectorAll('li [role="switch"]'), (row) =>
			row.getAttribute("aria-label"),
		);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OrganizationChatModelsSection
						organizationId="example"
						initialPreferences={null}
					/>
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(rows()).toHaveLength(3));
		const search = host.querySelector<HTMLInputElement>(
			'input[type="search"]',
		)!;
		const enterSearch = async (value: string) => {
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(search, value);
				search.dispatchEvent(new Event("input", { bubbles: true }));
			});
		};
		const labelled = (text: string) =>
			Array.from(host.querySelectorAll("input[aria-label]")).filter((input) =>
				input.getAttribute("aria-label")!.includes(text),
			);
		expect(labelled("Display name for Example Mini")).toHaveLength(1);
		expect(labelled("Note for Example Mini")).toHaveLength(1);
		expect(labelled("openai/example-mini")).toHaveLength(0);
		await enterSearch(" MINI ");
		expect(rows()).toEqual(["Show Example Mini", "Show Other Mini"]);
		const provider = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Filter chat models by provider"]',
		)!;
		await act(async () => provider.click());
		const option = Array.from(
			document.querySelectorAll<HTMLElement>('[role="option"]'),
		).find((item) => item.textContent === "OpenAI")!;
		await act(async () => option.click());
		expect(rows()).toEqual(["Show Example Mini"]);
		expect(
			host.querySelector<HTMLButtonElement>(
				'button[aria-label="Move Example Mini up"]',
			)?.disabled,
		).toBe(false);
		await enterSearch("missing");
		expect(rows()).toEqual([]);
		expect(host.textContent).toContain("No chat models match your filters.");
		await enterSearch("");
		expect(rows()).toEqual(["Show Example Base", "Show Example Mini"]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
