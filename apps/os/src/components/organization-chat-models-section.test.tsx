import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OrganizationChatModelsSection } from "./organization-chat-models-section";

const update = vi.hoisted(() => vi.fn(async () => ({})));

vi.mock("@/lib/api", () => ({
	osApi: {
		organizations: { update },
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

it("saves the reset only after the person confirms it", async () => {
	update.mockClear();
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const button = (label: string) =>
		Array.from(document.querySelectorAll("button")).find(
			(item) => item.textContent === label,
		)!;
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
		await vi.waitFor(() => expect(button("Show every model")).toBeTruthy());
		await act(async () => button("Show every model").click());
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				"Display names and notes are kept",
			),
		);
		expect(update).not.toHaveBeenCalled();
		await act(async () => button("Cancel").click());
		expect(update).not.toHaveBeenCalled();
		await act(async () => button("Show every model").click());
		await vi.waitFor(() => expect(button("Cancel")).toBeTruthy());
		const confirm = Array.from(document.querySelectorAll("button")).filter(
			(item) => item.textContent === "Show every model",
		);
		await act(async () => confirm[confirm.length - 1]!.click());
		await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
		expect(update).toHaveBeenCalledWith({
			organizationId: "example",
			metadata: { chatModels: null },
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("shows skeleton rows instead of loading text while the catalog is pending", () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		act(() => {
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<OrganizationChatModelsSection
						organizationId="example"
						initialPreferences={null}
					/>
				</QueryClientProvider>,
			);
		});
		const status = host.querySelector('[role="status"]');
		expect(status?.querySelectorAll('[data-slot="skeleton"]').length).toBe(5);
		expect(host.textContent).not.toContain("Loading chat models");
	} finally {
		act(() => root.unmount());
		host.remove();
	}
});
