import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	effectiveProviders,
	gatewayProviderId,
	isOwnKeyInstance,
} from "@tedix/api-contract/utils/runner-providers";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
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
const { GoodAtPopover } = await import("./coding-models-editors");
const { UsageTab } = await import("./coding-models-usage-tab");
const { OverviewTab } = await import("./coding-models-overview-tab");
const { ProviderKeyDialog } = await import("./coding-model-add-dialog");
const { ProviderGatewayDialog } = await import("./provider-gateway-dialog");

const input = (label: string) =>
	document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const enter = async (label: string, value: string) =>
	act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(input(label), value);
		input(label).dispatchEvent(new Event("input", { bubbles: true }));
	});
const save = () =>
	[...document.querySelectorAll("button")].find(
		(button) => button.textContent?.trim() === "Save and test",
	)!;
const submit = async () => act(async () => save().click());

it("saves the trimmed Good at line and skips whitespace-only edits", async () => {
	const onSave = vi.fn();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<GoodAtPopover
					name="Example"
					saved=" Coding "
					busy={false}
					onSave={onSave}
				/>,
			),
		);
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>(
					'button[aria-label="Edit what Example is good at"]',
				)!
				.click(),
		);
		const saveButton = [...document.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Save",
		)!;
		await enter("What Example is good at", "Coding");
		expect(saveButton.disabled).toBe(true);

		await enter("What Example is good at", "  Refactors  ");
		await act(async () => saveButton.click());
		expect(onSave).toHaveBeenCalledExactlyOnceWith("Refactors");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("checks Cloudflare account and gateway ids before the dialogs save", async () => {
	const accountId = "0123456789abcdef0123456789abcdef";
	const onKeySave = vi.fn(async () => ({ ok: true, model: null }));
	const onGatewaySave = vi.fn(async () => {
		throw new Error("stop");
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<ProviderKeyDialog
					open
					onOpenChange={vi.fn()}
					replacing={{ vendor: "workers-ai" }}
					initialName="Workers AI"
					onSave={onKeySave}
				/>,
			),
		);
		await enter("API token", "token-value");
		for (const bad of ["abc", "https://example.com/" + accountId]) {
			await enter("Account ID", bad);
			expect(document.body.textContent).toContain("32-character account id");
			expect(save().disabled).toBe(true);
			await submit();
		}
		expect(onKeySave).not.toHaveBeenCalled();
		await enter(
			"Account ID",
			`https://dash.cloudflare.com/${accountId}/ai-gateway`,
		);
		expect(input("Account ID").value).toBe(accountId);
		expect(document.body.textContent).not.toContain("32-character account id");
		await submit();
		expect(onKeySave).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				settings: { vendor: "workers-ai", accountId },
				secret: "token-value",
			}),
		);

		await act(async () =>
			root.render(
				<ProviderGatewayDialog
					open
					onOpenChange={vi.fn()}
					replacing={{
						name: "Gateway",
						settings: {
							type: "cloudflare-ai-gateway",
							accountId: "",
							gatewayId: "",
						},
					}}
					onSave={onGatewaySave}
					onModels={vi.fn()}
				/>,
			),
		);
		await enter("API token", "token-value");
		await enter("Model to test", "openai/gpt-5-mini");
		await enter("Account ID", accountId);
		for (const bad of ["My Gateway", "-gw", "a".repeat(65)]) {
			await enter("Gateway ID", bad);
			expect(document.body.textContent).toContain("lowercase letters");
			expect(save().disabled).toBe(true);
		}
		await enter("Account ID", "abc");
		await enter("Gateway ID", "my-gateway_1");
		expect(save().disabled).toBe(true);
		await enter("Account ID", accountId);
		expect(save().disabled).toBe(false);
		await submit();
		expect(onGatewaySave).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				settings: {
					type: "cloudflare-ai-gateway",
					accountId,
					gatewayId: "my-gateway_1",
				},
			}),
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("shows a friendly message when saving and testing a provider key throws", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<ProviderKeyDialog
					open
					onOpenChange={vi.fn()}
					replacing={{ vendor: "openai" }}
					initialName="OpenAI"
					onSave={vi.fn().mockRejectedValue(new TypeError("Failed to fetch"))}
				/>,
			),
		);
		await enter("API key", "example-key");
		await submit();

		expect(document.body.textContent).toContain(
			"The request failed. Try again.",
		);
		expect(document.body.textContent).not.toContain("Failed to fetch");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("retries a failed provider key test in the same dialog", async () => {
	const onSave = vi
		.fn()
		.mockResolvedValueOnce({ ok: false, model: null })
		.mockResolvedValueOnce({ ok: true, model: "example-model" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<ProviderKeyDialog
					open
					onOpenChange={vi.fn()}
					replacing={{ vendor: "workers-ai" }}
					initialName="Workers AI"
					onSave={onSave}
				/>,
			),
		);
		const accountId = "0123456789abcdef0123456789abcdef";
		await enter("Account ID", accountId);
		await enter("API token", "rejected-token");
		await submit();

		expect(document.body.textContent).toContain("Test call failed");
		expect(input("API token").value).toBe("");
		await enter("API token", "corrected-token");
		expect(document.body.textContent).not.toContain("Test call failed");
		expect(save().disabled).toBe(false);
		await submit();

		expect(onSave).toHaveBeenCalledTimes(2);
		expect(onSave).toHaveBeenLastCalledWith(
			expect.objectContaining({
				settings: { vendor: "workers-ai", accountId },
				secret: "corrected-token",
			}),
		);
		expect(document.body.textContent).toContain("Test call passed");
		expect(save().disabled).toBe(true);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("names the chat default and requires confirmation of every use before removal", async () => {
	const providerId = "gateway/example";
	const previousUrl = location.href;
	history.replaceState(
		null,
		"",
		"/account/settings/models?provider=gateway%2Fexample",
	);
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
			expect(
				element('[role="dialog"] [role="tab"][aria-selected="true"]', "Usage"),
			).toBeDefined();
		});
		await click('[role="dialog"] button[aria-label="Close"]');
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
			"Reported by Example Mac (Any computer)",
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
		history.replaceState(null, "", previousUrl);
		vi.unstubAllGlobals();
	}
});

it("does not save a listed model and keeps a new id until the save succeeds", async () => {
	const providerId = "gateway/example";
	const previousUrl = location.href;
	history.replaceState(
		null,
		"",
		"/account/settings/models?provider=gateway%2Fexample",
	);
	const policy: OrganizationRunnerPolicy = {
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
	};
	const pending = Promise.withResolvers<void>();
	const save = vi.fn(
		async ({ policy }: { policy: OrganizationRunnerPolicy }) => {
			await pending.promise;
			return { revision: 2, policy };
		},
	);
	save.mockRejectedValueOnce(new Error("save failed"));
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": { current: { revision: 1, policy } },
		"dispatcherHealth.setRunnerPolicy": save,
		"dispatcherHealth.list": { data: [] },
		"dispatcherHealth.getProviderKeySpend": { providers: [] },
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"routingMode.get": { canEdit: true },
		"userSettings.getContext": {},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			);
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const modelsTab = [
			...document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
		].find((button) => button.textContent?.trim() === "Models")!;
		await act(async () => modelsTab.click());
		const input = document.querySelector<HTMLInputElement>(
			'input[placeholder="Add a model by id"]',
		)!;
		const form = input.form!;
		const add = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
		const submit = () =>
			act(async () => {
				add.click();
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		const enter = async (value: string) =>
			act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});

		await enter(" openai/example-model ");
		await submit();
		expect(form.querySelector("[aria-live]")?.textContent).toBe(
			"Already listed",
		);
		expect(save).not.toHaveBeenCalled();
		expect(input.value).toBe(" openai/example-model ");

		await enter("openai/custom-model");
		await submit();
		expect(host.textContent).toContain("save failed");
		expect(input.value).toBe("openai/custom-model");
		expect(form.textContent).not.toContain("Already listed");

		await submit();
		expect(save).toHaveBeenCalledTimes(2);
		expect(input.value).toBe("openai/custom-model");
		await act(async () => pending.resolve());
		expect(input.value).toBe("");
		expect(form.closest('[role="tabpanel"]')?.textContent).toContain(
			"openai/custom-model",
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		history.replaceState(null, "", previousUrl);
		vi.unstubAllGlobals();
	}
});

it("refreshes models up to the provider limit and reports what was left out", async () => {
	const providerId = "gateway/example";
	const previousUrl = location.href;
	history.replaceState(
		null,
		"",
		"/account/settings/models?provider=gateway%2Fexample",
	);
	const policy: OrganizationRunnerPolicy = {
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
				models: { "openai/existing": { goodAt: "Coding" } },
			},
		},
	};
	const listed = Array.from({ length: 500 }, (_, i) => `openai/model-${i}`);
	const getRunnerPolicy = { current: { revision: 1, policy } };
	const save = vi.fn(({ policy }: { policy: OrganizationRunnerPolicy }) => {
		getRunnerPolicy.current = { revision: 2, policy };
		return getRunnerPolicy.current;
	});
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": getRunnerPolicy,
		"dispatcherHealth.setRunnerPolicy": save,
		"dispatcherHealth.testRunnerGateway": {
			status: "unreachable",
			models: listed,
			call: { model: "openai/retired", error: "HTTP 404" },
		},
		"dispatcherHealth.list": { data: [] },
		"dispatcherHealth.getProviderKeySpend": { providers: [] },
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"routingMode.get": { canEdit: true },
		"userSettings.getContext": {},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const click = async (selector: string, label: string) => {
		const button = await vi.waitFor(() => {
			const match = [
				...document.querySelectorAll<HTMLButtonElement>(selector),
			].find((node) => node.textContent?.trim() === label && !node.disabled);
			expect(match).toBeDefined();
			return match!;
		});
		await act(async () => button.click());
	};
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			),
		);
		await click('[role="tab"]', "Models");
		await click("button", "Refresh models");
		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Added 499 models");
			expect(document.body.textContent).toContain("1 model left out");
		});
		const savedModels =
			save.mock.calls[0]![0].policy.providers![providerId]!.models;
		expect(savedModels).toEqual({
			"openai/existing": { goodAt: "Coding" },
			...Object.fromEntries(
				listed.slice(0, 499).map((id) => [id, { hidden: true }]),
			),
		});

		await click("button", "Refresh models");
		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("1 model left out");
			expect(document.body.textContent).not.toContain("Added 499 models");
		});
		expect(save).toHaveBeenCalledTimes(1);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		history.replaceState(null, "", previousUrl);
		vi.unstubAllGlobals();
	}
});

it("keeps an off gateway off when Test connection passes", async () => {
	const providerId = "gateway/example";
	const policy: OrganizationRunnerPolicy = {
		...platformRunnerPolicy,
		providers: {
			[providerId]: {
				name: "Example gateway",
				kind: "gateway",
				enabled: false,
				billing: "Your gateway",
				efforts: [],
				gateway: {
					type: "openai-compatible",
					baseUrl: "https://example.com/v1",
					keySecretRef: "EXAMPLE_GATEWAY_KEY",
				},
				models: {},
			},
		},
	};
	const getRunnerPolicy = { current: { revision: 1, policy } };
	const save = vi.fn(({ policy }: { policy: OrganizationRunnerPolicy }) => {
		getRunnerPolicy.current = { revision: 2, policy };
		return getRunnerPolicy.current;
	});
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": getRunnerPolicy,
		"dispatcherHealth.setRunnerPolicy": save,
		"dispatcherHealth.testRunnerGateway": {
			status: "ok",
			models: ["openai/answering"],
			call: { ok: true, model: "openai/answering" },
		},
		"dispatcherHealth.list": { data: [] },
		"dispatcherHealth.getProviderKeySpend": { providers: [] },
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"routingMode.get": { canEdit: true },
		"userSettings.getContext": {},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const click = async (selector: string, label: string) => {
		const element = await vi.waitFor(() => {
			const match = [...document.querySelectorAll<HTMLElement>(selector)].find(
				(node) =>
					label.startsWith("Actions for")
						? node.getAttribute("aria-label") === label
						: node.textContent?.trim() === label,
			);
			expect(match).toBeDefined();
			return match!;
		});
		await act(async () => element.click());
	};
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			),
		);
		await click("button", "Actions for Example gateway");
		await click('[role="menuitem"]', "Test connection");
		await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		const saved = save.mock.calls[0]![0].policy.providers![providerId]!;
		expect(saved.enabled).toBe(false);
		expect(Object.keys(saved.models)).toEqual(["openai/answering"]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("shows thousands separators for call counts on the Usage tab", () => {
	const host = document.createElement("div");
	host.innerHTML = renderToStaticMarkup(
		<UsageTab
			provider={{
				name: "Example provider",
				kind: "api_key",
				enabled: true,
				billing: "Your own key",
				apiKey: { vendor: "anthropic", secretRef: "EXAMPLE_KEY" },
				efforts: [],
				models: {},
			}}
			live={undefined}
			spend={{
				costUsd: 3,
				calls: 12345,
				lastSuccessAt: null,
				lastErrorAt: null,
				lastErrorModel: null,
				daily: [{ day: "2026-12-01", costUsd: 1, calls: 11000 }],
				models: [{ model: "example", tokens: 20000, calls: 12000, costUsd: 2 }],
			}}
			spendState={{
				isPending: false,
				isError: false,
				error: null,
				isFetching: false,
				refetch: vi.fn(),
			}}
		/>,
	);

	expect(host.textContent).toContain("12,345");
	expect(host.querySelector("tbody tr")?.children[2]?.textContent).toBe(
		"12,000",
	);
	expect(
		host.querySelector('[role="img"] [title]')?.getAttribute("title"),
	).toBe("Dec 1, 2026: $1.00, 11,000 calls");
	expect(host.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(
		"Daily spend this month: Dec 1, 2026 $1.00",
	);
	expect(host.textContent).toContain("Dec 1, 2026");
	expect(host.textContent).not.toContain("2026-12-01");
});

it("shows a skeleton while the Usage tab spend is pending", () => {
	const host = document.createElement("div");
	host.innerHTML = renderToStaticMarkup(
		<UsageTab
			provider={{
				name: "Example provider",
				kind: "api_key",
				enabled: true,
				billing: "Your own key",
				apiKey: { vendor: "anthropic", secretRef: "EXAMPLE_KEY" },
				efforts: [],
				models: {},
			}}
			live={undefined}
			spend={undefined}
			spendState={{
				isPending: true,
				isError: false,
				error: null,
				isFetching: true,
				refetch: vi.fn(),
			}}
		/>,
	);

	expect(
		host.querySelector('[aria-busy="true"] [data-slot="skeleton"]'),
	).not.toBeNull();
	expect(host.textContent).not.toContain("Loading this month's usage…");
});

const overviewProvider = {
	name: "Example provider",
	kind: "api_key" as const,
	enabled: true,
	billing: "Your own key",
	apiKey: { vendor: "anthropic" as const, secretRef: "EXAMPLE_KEY" },
	efforts: [],
	models: {},
};

it("explains a failed spend read in the provider row and retries without opening details", async () => {
	const reason = "Spend service is temporarily unavailable.";
	const loadSpend = vi
		.fn()
		.mockRejectedValueOnce(new Error(reason))
		.mockResolvedValueOnce({ providers: [] });
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": {
			current: {
				revision: 1,
				policy: {
					...platformRunnerPolicy,
					providers: { "key/example": overviewProvider },
				},
			},
		},
		"dispatcherHealth.getProviderKeySpend": loadSpend,
		"dispatcherHealth.list": { data: [] },
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"routingMode.get": { canEdit: false },
		"userSettings.getContext": {},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			),
		);
		const retry = await vi.waitFor(() => {
			const button = host.querySelector<HTMLButtonElement>(
				'button[aria-label="Retry loading spend for Example provider"]',
			);
			expect(button).not.toBeNull();
			return button!;
		});
		const row = retry.closest("li")!;
		expect(row.querySelector(`[title="${reason}"]`)?.textContent).toBe(
			"Spend unavailable",
		);
		expect(retry.parentElement).toBe(row);

		await act(async () => retry.click());
		await vi.waitFor(() => expect(row.textContent).toContain("$0.00"));
		expect(loadSpend).toHaveBeenCalledTimes(2);
		expect(row.textContent).not.toContain("Spend unavailable");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

function renderOverview(
	spendState: Parameters<typeof OverviewTab>[0]["spendState"],
) {
	return (
		<OverviewTab
			id="key/example"
			provider={overviewProvider}
			live={undefined}
			spend={undefined}
			spendState={spendState}
			keyHint={{ state: "loading" }}
			test={null}
			canEdit={false}
			busy={false}
			catalog={[]}
			onEfforts={vi.fn()}
			onAddModels={vi.fn()}
		/>
	);
}

it("shows skeletons instead of Loading text on the Overview tab", () => {
	const host = document.createElement("div");
	host.innerHTML = renderToStaticMarkup(
		renderOverview({
			isPending: true,
			isError: false,
			error: null,
			isFetching: true,
			refetch: vi.fn(),
		}),
	);

	expect(host.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(2);
	expect(host.textContent).not.toContain("Loading");
});

it("offers Retry on the Overview tab when the spend read fails", async () => {
	const refetch = vi.fn();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				renderOverview({
					isPending: false,
					isError: true,
					error: new Error("Spend service is temporarily unavailable."),
					isFetching: false,
					refetch,
				}),
			),
		);
		expect(host.textContent).toContain("Usage could not be loaded");
		const retry = [...host.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Retry",
		);
		expect(retry).toBeDefined();
		await act(async () => retry!.click());
		expect(refetch).toHaveBeenCalledTimes(1);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("shows the spend error in the Usage tab and allows retrying", async () => {
	const providerId = "gateway/example";
	const previousUrl = location.href;
	history.replaceState(
		null,
		"",
		"/account/settings/models?provider=gateway%2Fexample",
	);
	const spend = vi
		.fn()
		.mockRejectedValueOnce(new Error("spend unavailable"))
		.mockResolvedValue({ providers: [] });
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
				},
			},
		},
		"dispatcherHealth.list": { data: [] },
		"dispatcherHealth.getProviderKeySpend": spend,
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"routingMode.get": { canEdit: true },
		"userSettings.getContext": {},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const retry = () =>
		[...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find(
			(node) => node.textContent?.trim() === "Retry",
		);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Usage could not be loaded");
			expect(retry()).toBeDefined();
		});
		const loadError = document.querySelector(
			'[role="dialog"] [data-slot="load-error"]',
		);
		const details = [...(loadError?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent?.trim() === "Details",
		);
		expect(details).toBeDefined();
		await act(async () => details!.click());
		expect(details?.getAttribute("aria-expanded")).toBe("true");
		expect(loadError?.textContent).toContain("spend unavailable");
		expect(spend).toHaveBeenCalledTimes(1);
		await act(async () => {
			retry()!.click();
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await vi.waitFor(() => {
			expect(spend).toHaveBeenCalledTimes(2);
			expect(document.body.textContent).not.toContain(
				"Usage could not be loaded",
			);
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		history.replaceState(null, "", previousUrl);
		vi.unstubAllGlobals();
	}
});

it("tells the person when a provider link names a provider the organization does not have", async () => {
	const previousUrl = location.href;
	history.replaceState(null, "", "/account/settings/models?provider=nope");
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": {
			current: { revision: 1, policy: platformRunnerPolicy },
		},
		"dispatcherHealth.list": { data: [] },
		"dispatcherHealth.getProviderKeySpend": { providers: [] },
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"routingMode.get": { canEdit: false },
		"userSettings.getContext": {},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => {
			expect(host.textContent).toContain(
				"That provider is not in this organization's list",
			);
		});
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		history.replaceState(null, "", previousUrl);
		vi.unstubAllGlobals();
	}
});

it("lets an admin add a second Bedrock row with its own secret, name and models", async () => {
	const firstId = "key/aws-bedrock";
	const first = {
		kind: "api_key" as const,
		name: "Bedrock US",
		enabled: true,
		billing: "Your own key",
		apiKey: {
			vendor: "aws-bedrock" as const,
			region: "us-east-1",
			accountId: "111122223333",
			secretRef: "US_KEY",
		},
		monthlySpendLimitUsd: 12,
		efforts: [],
		models: { "us.amazon.nova-micro-v1:0": {} },
	};
	let policy: OrganizationRunnerPolicy = {
		...platformRunnerPolicy,
		providers: { [firstId]: first },
	};
	const setSecret = vi.fn(() => ({}));
	const testKey = vi.fn(() => ({
		ok: true,
		model: "eu.amazon.nova-micro-v1:0",
		accountId: "111122223333",
	}));
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": () => ({
			current: { revision: 1, policy },
		}),
		"dispatcherHealth.setRunnerPolicy": (input: {
			policy: OrganizationRunnerPolicy;
		}) => {
			policy = input.policy;
			return { revision: 2, policy };
		},
		"dispatcherHealth.list": { data: [] },
		"dispatcherHealth.getProviderKeySpend": { providers: [] },
		"dispatcherHealth.testProviderKey": testKey,
		"userSettings.getContext": {
			organization: { id: "org-test" },
			authority: { authType: "user", role: "admin" },
		},
		"routingMode.get": { canEdit: false },
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"secrets.list": { data: [] },
		"secrets.set": setSecret,
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const get = async (selector: string, label?: string) =>
		vi.waitFor(() => {
			const element = [
				...document.querySelectorAll<HTMLElement>(selector),
			].find((node) => !label || node.textContent?.trim().startsWith(label));
			expect(element).toBeDefined();
			return element!;
		});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			),
		);
		const add = await get("button", "Add provider");
		await act(async () => add.click());
		const key = await get('[role="menuitem"]', "Your key");
		await act(async () => key.click());
		for (const [label, value] of [
			["Provider name", "Bedrock Europe"],
			["Region", "eu-west-1"],
			["Access key ID", "TESTACCESSKEYID0001"],
			["Secret access key", "example-secret-value"],
		]) {
			const input = await get(`input[aria-label="${label}"]`);
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
		}
		const save = await get("button", "Save and test");
		await act(async () => save.click());
		const providerRow = await get(
			'button[aria-label="Actions for Bedrock Europe"]',
		);
		expect(providerRow).toBeDefined();
		expect(
			await get('button[aria-label="Actions for Bedrock US"]'),
		).toBeDefined();
		expect(policy.providers?.[firstId]).toEqual(first);
		const second = Object.values(policy.providers ?? {}).find(
			(provider) => provider.name === "Bedrock Europe",
		);
		expect(second).toMatchObject({
			apiKey: { region: "eu-west-1", accountId: first.apiKey.accountId },
			models: { "eu.amazon.nova-micro-v1:0": {} },
		});
		const ref = second?.apiKey?.secretRef;
		expect(ref).not.toBe(first.apiKey.secretRef);
		expect(setSecret).toHaveBeenCalledExactlyOnceWith({
			organizationId: "org-test",
			name: ref,
			value: "TESTACCESSKEYID0001:example-secret-value",
		});
		expect(testKey).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				apiKey: expect.objectContaining({ secretRef: ref }),
			}),
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("explains when the key hint is unavailable and lets the user retry a failed load", async () => {
	const previousUrl = location.href;
	history.replaceState(
		null,
		"",
		"/account/settings/models?provider=key%2Faws-bedrock",
	);
	const policy: OrganizationRunnerPolicy = {
		...platformRunnerPolicy,
		providers: {
			"key/aws-bedrock": {
				kind: "api_key",
				name: "Bedrock US",
				enabled: true,
				billing: "Your own key",
				apiKey: {
					vendor: "aws-bedrock",
					region: "us-east-1",
					secretRef: "US_KEY",
				},
				efforts: [],
				models: { "us.amazon.nova-micro-v1:0": {} },
			},
		},
	};
	const keyFact = async (
		role: string,
		secrets: unknown,
		check?: (fact: HTMLElement) => Promise<void>,
	) => {
		api.reads = {
			"dispatcherHealth.getRunnerPolicy": { current: { revision: 1, policy } },
			"dispatcherHealth.list": { data: [] },
			"dispatcherHealth.getProviderKeySpend": { providers: [] },
			"modelCatalog.listProviderModels": { models: [] },
			"modelCatalog.list": { models: [] },
			"routingMode.get": { canEdit: role === "admin" },
			"userSettings.getContext": {
				organization: { id: "org-test" },
				authority: { authType: "user", role },
			},
			"secrets.list": secrets,
		};
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const find = (selector: string, text: string) =>
			[...document.querySelectorAll<HTMLElement>(selector)].find(
				(node) => node.textContent?.trim() === text,
			);
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<CodingModelsApp />
					</QueryClientProvider>,
				),
			);
			const overview = await vi.waitFor(() => {
				const tab = find('[role="dialog"] [role="tab"]', "Overview");
				expect(tab).toBeDefined();
				return tab!;
			});
			await act(async () => overview.click());
			const fact = await vi.waitFor(() => {
				const term = find('[role="dialog"] dt', "Key");
				expect(term).toBeDefined();
				return term!.nextElementSibling as HTMLElement;
			});
			await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
			await check?.(fact);
			return { fact, replace: find("button", "Replace key") };
		} finally {
			await act(async () => root.unmount());
			client.clear();
			host.remove();
		}
	};
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		const missing = await keyFact("admin", { data: [] });
		expect(missing.fact.textContent).toContain("Missing");
		expect(missing.replace).toBeDefined();
		const member = await keyFact("member", { data: [] });
		expect(member.fact.textContent).toContain(
			"Only owners and admins see the hint",
		);
		const pending = await keyFact("admin", () => new Promise(() => {}));
		expect(pending.fact.querySelector('[aria-busy="true"]')).not.toBeNull();
		expect(pending.fact.textContent).not.toContain("Loading");
		expect(pending.fact.textContent).not.toContain("Hidden");
		const listSecrets = vi
			.fn()
			.mockRejectedValueOnce(new Error("Could not list secrets"))
			.mockResolvedValue({ data: [{ name: "US_KEY", hint: "…abcd" }] });
		await keyFact("admin", listSecrets, async (fact) => {
			await vi.waitFor(() =>
				expect(fact.textContent).toContain("Key could not be loaded"),
			);
			expect(listSecrets).toHaveBeenCalledTimes(1);
			const retry = [...fact.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === "Try again",
			);
			expect(retry).toBeDefined();
			await act(async () => retry!.click());
			await vi.waitFor(() => expect(fact.textContent).toContain("…abcd"));
			expect(listSecrets).toHaveBeenCalledTimes(2);
			expect(fact.textContent).not.toContain("Key could not be loaded");
		});
	} finally {
		history.replaceState(null, "", previousUrl);
		vi.unstubAllGlobals();
	}
});

async function saveProviderKey(
	test: {
		ok: boolean;
		model?: string;
		error?: string;
	},
	{
		mode = "replace key",
		enabled = true,
		newerRevisionDuringTest = false,
	}: {
		mode?: "replace key" | "replace gateway" | "add gateway";
		enabled?: boolean;
		newerRevisionDuringTest?: boolean;
	} = {},
) {
	let serverRevision = 1;
	const sentRevisions: number[] = [];
	const isGateway = mode !== "replace key";
	const name = isGateway ? "Example Gateway" : "Anthropic";
	const providerId = isGateway ? gatewayProviderId(name)! : "key/anthropic";
	const baseUrl = "https://gateway.example.com/v1";
	let policy: OrganizationRunnerPolicy = {
		...platformRunnerPolicy,
		providers:
			mode === "add gateway"
				? {}
				: {
						[providerId]: {
							name,
							enabled,
							billing: "Your own key",
							efforts: [],
							models: {},
							...(isGateway
								? {
										kind: "gateway",
										gateway: {
											type: "openai-compatible",
											baseUrl,
											keySecretRef: "PROVIDER_OLD_KEY",
										},
									}
								: {
										kind: "api_key",
										apiKey: {
											vendor: "anthropic",
											secretRef: "PROVIDER_OLD_KEY",
										},
									}),
						},
					},
	};
	let stored =
		mode === "add gateway"
			? []
			: [{ id: "secret-old", name: "PROVIDER_OLD_KEY", hint: "…old1" }];
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": () => ({
			current: { revision: serverRevision, policy },
		}),
		"dispatcherHealth.setRunnerPolicy": (input: {
			expectedRevision: number;
			policy: OrganizationRunnerPolicy;
		}) => {
			sentRevisions.push(input.expectedRevision);
			if (input.expectedRevision !== serverRevision)
				throw Object.assign(new Error("Revision conflict"), {
					code: "CONFLICT",
				});
			policy = input.policy;
			serverRevision += 1;
			return { revision: serverRevision, policy };
		},
		"dispatcherHealth.list": { data: [] },
		"dispatcherHealth.getProviderKeySpend": { providers: [] },
		"dispatcherHealth.testProviderKey": async () => {
			if (newerRevisionDuringTest) {
				// Another admin saves while the key test runs; the page refetches.
				serverRevision += 1;
				await client.invalidateQueries();
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			return { model: null, ...test };
		},
		"dispatcherHealth.testRunnerGateway": {
			models: [],
			call: { model: null, ...test },
		},
		"userSettings.getContext": {
			organization: { id: "org-test" },
			authority: { authType: "user", role: "admin" },
		},
		"routingMode.get": { canEdit: true },
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"secrets.list": () => ({ data: stored }),
		"secrets.set": (input: { name: string }) => {
			const item = {
				id: `secret-${input.name}`,
				name: input.name,
				hint: "…new9",
			};
			stored = [...stored.filter((s) => s.name !== input.name), item];
			return item;
		},
		"secrets.delete": (input: { secretId: string }) => {
			stored = stored.filter((s) => s.id !== input.secretId);
			return { success: true };
		},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const get = async (selector: string, label?: string) =>
		vi.waitFor(() => {
			const element = [
				...document.querySelectorAll<HTMLElement>(selector),
			].find((node) => !label || node.textContent?.trim().startsWith(label));
			expect(element).toBeDefined();
			return element!;
		});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			),
		);
		if (mode === "add gateway") {
			await act(async () => (await get("button", "Add provider")).click());
			await act(async () =>
				(await get('[role="menuitem"]', "Your gateway")).click(),
			);
			await get('input[aria-label="Name"]');
			await enter("Name", name);
			await enter("Address", baseUrl);
		} else {
			await act(async () =>
				(await get(`button[aria-label="Actions for ${name}"]`)).click(),
			);
			await act(async () =>
				(await get('[role="menuitem"]', "Replace key")).click(),
			);
		}
		await get('input[aria-label="API key"]');
		await enter("API key", "sk-ant-new-value");
		await submit();
		await vi.waitFor(() =>
			expect(document.body.textContent).toMatch(
				/Test call (passed|failed)|Revision conflict/,
			),
		);
		return {
			sentRevisions,
			provider: policy.providers?.[providerId],
			secrets: stored.map((s) => s.name),
			text: document.body.textContent ?? "",
		};
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
}

it("keeps the working key and provider on when a replacement key fails its test", async () => {
	const { provider, secrets, text } = await saveProviderKey({
		ok: false,
		error: "Invalid key",
	});
	expect(text).toContain("Test call failed; your current key is unchanged");
	expect(provider).toMatchObject({
		enabled: true,
		apiKey: { secretRef: "PROVIDER_OLD_KEY" },
	});
	expect(secrets).toEqual(["PROVIDER_OLD_KEY"]);
});

it.each([
	{ mode: "replace key", enabled: true },
	{ mode: "replace key", enabled: false },
	{ mode: "replace gateway", enabled: false },
] as const)(
	"$mode saves the passing replacement and preserves enabled=$enabled",
	async ({ mode, enabled }) => {
		const { provider, secrets, text } = await saveProviderKey(
			{ ok: true, model: "example-model" },
			{ mode, enabled },
		);
		expect(provider?.enabled).toBe(enabled);
		const gateway = provider?.gateway;
		const ref =
			gateway?.type === "openai-compatible"
				? gateway.keySecretRef
				: provider?.apiKey?.secretRef;
		expect(ref).toMatch(/^PROVIDER_[A-F0-9]{32}_KEY$/);
		expect(secrets).toEqual([ref]);
		expect(text).toContain("on/off setting is unchanged");
	},
);

it.each([true, false])(
	"adds a gateway with enabled=%s when its test returns that result",
	async (ok) => {
		const { provider } = await saveProviderKey(
			{ ok, model: "example-model" },
			{ mode: "add gateway" },
		);
		expect(provider?.enabled).toBe(ok);
	},
);

it("does not overwrite a newer revision that arrives while a replacement key is tested", async () => {
	const { sentRevisions, provider, secrets, text } = await saveProviderKey(
		{ ok: true, model: "claude-example" },
		{ newerRevisionDuringTest: true },
	);
	expect(sentRevisions).toEqual([1]);
	expect(text).toContain("Revision conflict");
	expect(provider?.apiKey?.secretRef).toBe("PROVIDER_OLD_KEY");
	expect(secrets).toEqual(["PROVIDER_OLD_KEY"]);
});

it("lets an administrator add an own key, including after a failed test and a retry", async () => {
	let policy: OrganizationRunnerPolicy = platformRunnerPolicy;
	const accepted: OrganizationRunnerPolicy[] = [];
	let tests = 0;
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": () => ({
			current: { revision: accepted.length + 1, policy },
		}),
		"dispatcherHealth.setRunnerPolicy": (input: {
			policy: OrganizationRunnerPolicy;
		}) => {
			const before = effectiveProviders(policy);
			const after = effectiveProviders(input.policy);
			const added = Object.entries(after).filter(
				([id]) => !Object.hasOwn(before, id),
			);
			// The server's rule for an administrator: only new own-key instances.
			if (
				added.length === 0 ||
				!added.every(([id, provider]) => isOwnKeyInstance(id, provider)) ||
				Object.entries(before).some(
					([id, provider]) =>
						stableStringify(provider) !== stableStringify(after[id]),
				)
			)
				throw new Error("Administrators can add key providers");
			policy = input.policy;
			accepted.push(policy);
			return { revision: accepted.length + 1, policy };
		},
		"dispatcherHealth.list": { data: [] },
		"dispatcherHealth.getProviderKeySpend": { providers: [] },
		"dispatcherHealth.testProviderKey": () => ({
			model: null,
			...(++tests === 1 ? { ok: false, error: "Invalid key" } : { ok: true }),
		}),
		"userSettings.getContext": {
			organization: { id: "org-test" },
			authority: { authType: "user", role: "admin" },
		},
		"routingMode.get": { canEdit: false },
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"secrets.list": () => ({ data: [] }),
		"secrets.set": (input: { name: string }) => ({
			id: `secret-${input.name}`,
			name: input.name,
			hint: "…new9",
		}),
		"secrets.delete": () => ({ success: true }),
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const get = async (selector: string, label?: string) =>
		vi.waitFor(() => {
			const element = [
				...document.querySelectorAll<HTMLElement>(selector),
			].find((node) => !label || node.textContent?.trim().startsWith(label));
			expect(element).toBeDefined();
			return element!;
		});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			),
		);
		await act(async () => (await get("button", "Add provider")).click());
		await act(async () => (await get('[role="menuitem"]', "Your key")).click());
		await get('input[aria-label="Provider name"]');
		await enter("Provider name", "Bedrock Europe");
		await enter("Access key ID", "AKIAEXAMPLE");
		await enter("Secret access key", "secret-one");
		await submit();
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("Test call failed"),
		);
		await enter("Secret access key", "secret-two");
		await submit();
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("Test call passed"),
		);
		expect(document.body.textContent).not.toContain("Administrators can add");
		expect(accepted).toHaveLength(2);
		const added = accepted.map((saved) =>
			Object.values(saved.providers ?? {})
				.filter((provider) => provider.kind === "api_key")
				.map((provider) => provider.enabled),
		);
		expect(added[0]).toEqual([false]);
		expect(added[1]).toHaveLength(2);
		expect(added[1]).toEqual(expect.arrayContaining([false, true]));
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("names the coding Work menu action by whether the provider is already used for coding Work", async () => {
	const gateway = (name: string, useForCodingWork?: boolean) => ({
		name,
		kind: "gateway" as const,
		enabled: true,
		billing: "Your gateway",
		efforts: [],
		gateway: {
			type: "openai-compatible" as const,
			baseUrl: "https://example.com/v1",
			keySecretRef: "EXAMPLE_GATEWAY_KEY",
		},
		models: {},
		...(useForCodingWork === undefined ? {} : { useForCodingWork }),
	});
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": {
			current: {
				revision: 1,
				policy: {
					...platformRunnerPolicy,
					providers: {
						"gateway/on": gateway("Gateway on", true),
						"gateway/off": gateway("Gateway off"),
					},
				},
			},
		},
		"dispatcherHealth.list": { data: [] },
		"dispatcherHealth.getProviderKeySpend": { providers: [] },
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"routingMode.get": { canEdit: true },
		"userSettings.getContext": {},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const menuLabels = async (provider: string) => {
		await act(async () => {
			document
				.querySelector<HTMLElement>(
					`button[aria-label="Actions for ${provider}"]`,
				)!
				.click();
		});
		const labels = await vi.waitFor(() => {
			const items = [
				...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
			].map((node) => node.textContent?.trim());
			expect(items).toContain("Details");
			return items;
		});
		await act(async () => {
			document.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			);
		});
		return labels;
	};
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() =>
			expect(
				document.querySelector('button[aria-label="Actions for Gateway on"]'),
			).not.toBeNull(),
		);
		const on = await menuLabels("Gateway on");
		expect(on).toContain("Stop using for coding Work");
		expect(on).not.toContain("Use for coding Work");
		await vi.waitFor(() =>
			expect(document.querySelector('[role="menuitem"]')).toBeNull(),
		);
		const off = await menuLabels("Gateway off");
		expect(off).toContain("Use for coding Work");
		expect(off).not.toContain("Stop using for coding Work");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("opens the spend limit with the provider's own saved limit and caps the amount", async () => {
	const provider = (name: string, limit: number) => ({
		kind: "api_key" as const,
		name,
		enabled: true,
		billing: "Your own key",
		apiKey: {
			vendor: "aws-bedrock" as const,
			region: "us-east-1",
			accountId: "111122223333",
			secretRef: `${name.toUpperCase()}_KEY`,
		},
		monthlySpendLimitUsd: limit,
		efforts: [],
		models: { "us.amazon.nova-micro-v1:0": {} },
	});
	const policy: OrganizationRunnerPolicy = {
		...platformRunnerPolicy,
		providers: {
			"key/aws-bedrock": provider("Alpha", 50),
			"key/aws-bedrock-2": provider("Beta", 20),
		},
	};
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": { current: { revision: 1, policy } },
		"dispatcherHealth.list": { data: [] },
		"dispatcherHealth.getProviderKeySpend": { providers: [] },
		"userSettings.getContext": {
			organization: { id: "org-test" },
			authority: { authType: "user", role: "admin" },
		},
		"routingMode.get": { canEdit: true },
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"secrets.list": { data: [] },
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const get = async (selector: string, label?: string) =>
		vi.waitFor(() => {
			const element = [
				...document.querySelectorAll<HTMLElement>(selector),
			].find((node) => !label || node.textContent?.trim().startsWith(label));
			expect(element).toBeDefined();
			return element!;
		});
	const openLimit = async (name: string) => {
		await act(async () =>
			(await get(`button[aria-label="Actions for ${name}"]`)).click(),
		);
		await act(async () =>
			(await get('[role="menuitem"]', "Set spend limit")).click(),
		);
		return get(
			'[role="dialog"] input[inputmode="decimal"]',
		) as Promise<HTMLInputElement>;
	};
	const closeLimit = async () => {
		await act(async () => (await get("button", "Cancel")).click());
		await vi.waitFor(() =>
			expect(document.querySelector('[role="dialog"]')).toBeNull(),
		);
	};
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CodingModelsApp />
				</QueryClientProvider>,
			),
		);
		const first = await openLimit("Alpha");
		expect(first.value).toBe("50");
		expect(
			(await get('[role="dialog"] button[type="submit"]')).hasAttribute(
				"disabled",
			),
		).toBe(true);
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(first, "10000001");
			first.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
			"10,000,000",
		);
		expect(
			(await get('[role="dialog"] button[type="submit"]')).hasAttribute(
				"disabled",
			),
		).toBe(true);
		await closeLimit();
		expect((await openLimit("Beta")).value).toBe("20");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("marks a negative spend limit invalid and links the error to the input", async () => {
	const { SpendLimitDialog } = await import("./coding-models-usage-tab");
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<SpendLimitDialog
					open
					onOpenChange={() => {}}
					providerId="key/aws-bedrock"
					provider={undefined}
					busy={false}
					onSave={() => {}}
				/>,
			),
		);
		const field = await vi.waitFor(() => {
			const found = document.querySelector<HTMLInputElement>(
				'[role="dialog"] input[inputmode="decimal"]',
			);
			expect(found).not.toBeNull();
			return found!;
		});
		expect(field.getAttribute("aria-invalid")).toBeNull();
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(field, "-5");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(field.getAttribute("aria-invalid")).toBe("true");
		const message = document.getElementById(
			field.getAttribute("aria-describedby")!,
		);
		expect(message?.textContent).toContain("Enter an amount above zero");
		expect(message?.getAttribute("aria-live")).toBe("polite");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("drops hidden rows from the bulk selection when the search changes", async () => {
	const { ModelsTab } = await import("./coding-models-models-tab");
	const onHidden = vi.fn();
	const provider = {
		name: "Gateway",
		kind: "gateway" as const,
		enabled: true,
		billing: "Your gateway",
		efforts: [],
		gateway: {
			type: "openai-compatible" as const,
			baseUrl: "https://example.com/v1",
			keySecretRef: "EXAMPLE_GATEWAY_KEY",
		},
		models: { "alpha-one": {}, "alpha-two": {}, "beta-one": {} },
	};
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const click = (selector: string) =>
		act(async () => document.querySelector<HTMLElement>(selector)!.click());
	const button = (label: string) =>
		[...document.querySelectorAll("button")].find(
			(node) => node.textContent?.trim() === label,
		);
	try {
		await act(async () =>
			root.render(
				<ModelsTab
					provider={provider}
					live={undefined}
					catalog={[]}
					catalogState={{ isPending: false, isError: false } as never}
					canEdit
					busy={false}
					onHidden={onHidden}
					onGoodAt={vi.fn()}
					onLimitsAndPrices={vi.fn()}
					onAddModels={vi.fn()}
				/>,
			),
		);
		await click('[aria-label="Select alpha-one"]');
		await click('[aria-label="Select alpha-two"]');
		expect(document.body.textContent).toContain("2 selected");

		const search = document.querySelector<HTMLInputElement>(
			'input[aria-label="Search Gateway models"]',
		)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(search, "beta");
			search.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(document.body.textContent).not.toContain("selected");
		expect(button("Turn off")).toBeUndefined();
		expect(onHidden).not.toHaveBeenCalled();

		await click('[aria-label="Select beta-one"]');
		expect(document.body.textContent).toContain("1 selected");
		await act(async () => button("Turn off")!.click());
		expect(onHidden).toHaveBeenCalledExactlyOnceWith(["beta-one"], true);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});
