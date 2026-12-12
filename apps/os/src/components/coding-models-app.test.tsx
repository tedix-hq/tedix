import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	reads: {} as Record<string, unknown>,
}));
vi.mock("@/lib/api", () => {
	const client = (path: string[]): unknown =>
		new Proxy(
			(input: unknown) => {
				const read = api.reads[path.join(".")];
				return Promise.resolve(typeof read === "function" ? read(input) : read);
			},
			{
				get: (_target, name) =>
					typeof name === "string" ? client([...path, name]) : undefined,
			},
		);
	return { osApi: client([]) };
});

const { CodingModelsApp } = await import("./coding-models-app");

it("names the chat default and requires confirmation of every use before removal", async () => {
	const providerId = "gateway/example";
	const modelRef = `${providerId}/openai/example-model`;
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": {
			current: {
				revision: 1,
				policy: {
					...platformRunnerPolicy,
					providers: {
						[providerId]: {
							name: "Example gateway",
							kind: "gateway",
							enabled: true,
							billing: "Your gateway",
							efforts: [],
							gateway: {
								type: "openai-compatible",
								baseUrl: "https://example.com/v1",
								keySecretRef: "EXAMPLE_GATEWAY_KEY",
							},
							models: { "openai/example-model": {} },
						},
					},
					routing: {
						...platformRunnerPolicy.routing,
						rules: [
							{
								name: "Coding",
								routes: [{ executor: "codex", model: modelRef }],
							},
						],
					},
				},
			},
		},
		"dispatcherHealth.list": {
			data: [
				{
					running: true,
					stale: false,
					observedAt: "2026-12-01T00:00:00Z",
					executor: "any-local",
					machineName: "Example Mac",
					duty: { providers: [{ id: providerId, connected: true }] },
				},
			],
		},
		"dispatcherHealth.getProviderKeySpend": {
			providers: [],
			checks: [
				{ providerId, checkedAt: "2026-12-02T00:33:00.000Z", ok: false },
			],
		},
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": {
			personChatModelRef: modelRef,
			models: [
				{
					ref: modelRef,
					provider: "gateway",
					label: "Example model",
					presentation: { displayName: "Team chat model" },
				},
			],
		},
		"routingMode.get": { canEdit: true },
		"userSettings.getContext": {},
		"workItems.list": ({
			disposition,
			offset,
		}: {
			disposition: string;
			offset: number;
		}) => ({
			data:
				disposition === "accepted" && offset === 100
					? [
							{
								id: "work-id",
								title: "Draft a report",
								metadata: {
									laneDispatch: { executor: "codex", model: modelRef },
								},
							},
						]
					: [],
			pagination: { hasMore: disposition === "accepted" && offset === 0 },
		}),
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const element = (selector: string, text?: string) =>
		[...document.querySelectorAll<HTMLElement>(selector)].find(
			(node) => !text || node.textContent?.trim() === text,
		);
	const click = async (selector: string, text?: string) => {
		const target = await vi.waitFor(() => {
			const found = element(selector, text);
			expect(found).toBeDefined();
			return found!;
		});
		await act(async () => {
			target.click();
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	};
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => {
			const row = 'ul[aria-label="Providers, in the order they are tried"] li';
			expect(element(`${row} time`)?.getAttribute("datetime")).toBe(
				"2026-12-02T00:33:00.000Z",
			);
			expect(element(row)?.textContent).toContain("Error");
		});
		await click('button[aria-label="Actions for Example gateway"]');
		await click('[role="menuitem"]', "Remove…");
		const remove = await vi.waitFor(() => {
			const button = element(
				'[role="alertdialog"] button',
				"Remove provider and key",
			);
			expect(button).toBeInstanceOf(HTMLButtonElement);
			return button as HTMLButtonElement;
		});
		const uses = [
			"Chat default model: Team chat model",
			`Routing rule Coding: ${modelRef}`,
			`Pinned Work Draft a report: ${modelRef}`,
			"Reported by Example Mac (Any local runner)",
		];
		expect(remove.disabled).toBe(true);
		for (const [index, use] of uses.entries()) {
			await click(`label:has([role="checkbox"][aria-label="${use}"]) input`);
			expect(remove.disabled).toBe(index < uses.length - 1);
		}
		await click(`label:has([role="checkbox"][aria-label="${uses[0]}"]) input`);
		expect(remove.disabled).toBe(true);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
