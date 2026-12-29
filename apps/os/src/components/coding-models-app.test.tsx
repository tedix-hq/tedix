import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ReactNode } from "react";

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

const gatewayId = "gateway/example";
const gateway = {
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
} satisfies NonNullable<OrganizationRunnerPolicy["providers"]>[string];

const bedrockId = "key/aws-bedrock";
const bedrock = {
	kind: "api_key",
	name: "Bedrock US",
	enabled: true,
	billing: "Your own key",
	apiKey: {
		vendor: "aws-bedrock",
		region: "us-east-1",
		accountId: "111122223333",
		secretRef: "US_KEY",
	},
	efforts: [],
	models: { "us.amazon.nova-micro-v1:0": {} },
} satisfies NonNullable<OrganizationRunnerPolicy["providers"]>[string];

const adminContext = {
	organization: { id: "org-test" },
	authority: { authType: "user", role: "admin" },
};

function runnerPolicy(
	providers: OrganizationRunnerPolicy["providers"],
): OrganizationRunnerPolicy {
	return { ...platformRunnerPolicy, providers };
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let previousUrl: string;

beforeEach(() => {
	previousUrl = location.href;
	history.replaceState(null, "", "/account/settings/models");
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	host.remove();
	history.replaceState(null, "", previousUrl);
	api.reads = {};
	vi.unstubAllGlobals();
});

const render = (content: ReactNode) => act(async () => root.render(content));

function renderApp(
	policy: OrganizationRunnerPolicy,
	reads: Record<string, unknown> = {},
	providerLink?: string,
) {
	if (providerLink)
		history.replaceState(
			null,
			"",
			`?provider=${encodeURIComponent(providerLink)}`,
		);
	api.reads = {
		"dispatcherHealth.getRunnerPolicy": { current: { revision: 1, policy } },
		"dispatcherHealth.list": { data: [] },
		"dispatcherHealth.getProviderKeySpend": { providers: [] },
		"modelCatalog.listProviderModels": { models: [] },
		"modelCatalog.list": { models: [] },
		"routingMode.get": { canEdit: true },
		"userSettings.getContext": {},
		"secrets.list": { data: [] },
		...reads,
	};
	return render(
		<QueryClientProvider client={client}>
			<CodingModelsApp />
		</QueryClientProvider>,
	);
}

function find<T extends HTMLElement = HTMLElement>(
	selector: string,
	text?: string,
) {
	return [...document.querySelectorAll<T>(selector)].find(
		(node) => text === undefined || node.textContent?.trim() === text,
	);
}

function get<T extends HTMLElement = HTMLElement>(
	selector: string,
	text?: string,
) {
	return vi.waitFor(() => {
		const element = find<T>(selector, text);
		expect(element, `${selector} ${text ?? ""}`).toBeDefined();
		return element!;
	});
}

async function click(selector: string, text?: string) {
	const element = await get(selector, text);
	await act(async () => element.click());
}

async function providerAction(name: string, action: string) {
	await click(`button[aria-label="Actions for ${name}"]`);
	await click('[role="menuitem"]', action);
}

const input = (label: string) =>
	document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const changeInput = (field: HTMLInputElement, value: string) =>
	act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
const enter = (label: string, value: string) =>
	changeInput(input(label), value);
const save = () => find<HTMLButtonElement>("button", "Save and test")!;
const submit = () => click("button", "Save and test");

it("saves the trimmed Good at line and skips whitespace-only edits", async () => {
	const onSave = vi.fn();
	await render(
		<GoodAtPopover
			name="Example"
			saved=" Coding "
			busy={false}
			onSave={onSave}
		/>,
	);
	await click('button[aria-label="Edit what Example is good at"]');
	const saveButton = await get<HTMLButtonElement>("button", "Save");
	await enter("What Example is good at", "Coding");
	expect(saveButton.disabled).toBe(true);
	await enter("What Example is good at", "  Refactors  ");
	await act(async () => saveButton.click());
	expect(onSave).toHaveBeenCalledExactlyOnceWith("Refactors");
});

it("checks Cloudflare account and gateway ids before the dialogs save", async () => {
	const accountId = "0123456789abcdef0123456789abcdef";
	const onKeySave = vi.fn(async () => ({ ok: true, model: null }));
	const onGatewaySave = vi.fn(async () => {
		throw new Error("stop");
	});
	await render(
		<ProviderKeyDialog
			open
			onOpenChange={vi.fn()}
			replacing={{ vendor: "workers-ai" }}
			initialName="Workers AI"
			onSave={onKeySave}
		/>,
	);
	await enter("API token", "token-value");
	await enter("Name", "");
	for (const bad of ["abc", "https://example.com/" + accountId]) {
		await enter("Account ID", bad);
		expect(save().disabled).toBe(true);
		await submit();
	}
	expect(onKeySave).not.toHaveBeenCalled();
	await enter(
		"Account ID",
		`https://dash.cloudflare.com/${accountId}/ai-gateway`,
	);
	await submit();
	expect(onKeySave).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			name: "Cloudflare Workers AI (your key)",
			settings: { vendor: "workers-ai", accountId },
			secret: "token-value",
		}),
	);

	await render(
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
	);
	await enter("API token", "token-value");
	await enter("Model to test", "openai/gpt-6-mini");
	await enter("Account ID", accountId);
	for (const bad of ["My Gateway", "-gw", "a".repeat(65)]) {
		await enter("Gateway ID", bad);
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
});

it("shows a friendly message when saving and testing a provider key throws", async () => {
	await render(
		<ProviderKeyDialog
			open
			onOpenChange={vi.fn()}
			replacing={{ vendor: "openai" }}
			initialName="OpenAI"
			onSave={vi.fn().mockRejectedValue(new TypeError("Failed to fetch"))}
		/>,
	);
	await enter("API key", "example-key");
	await submit();

	expect(document.body.textContent).toContain("The request failed. Try again.");
	expect(document.body.textContent).not.toContain("Failed to fetch");
});

it("names the chat default and requires confirmation of every use before removal", async () => {
	const modelRef = `${gatewayId}/openai/example-model`;
	await renderApp(
		{
			...runnerPolicy({
				"gateway/other": { ...gateway, name: "Other gateway" },
				[gatewayId]: gateway,
			}),
			routing: {
				...platformRunnerPolicy.routing,
				rules: [
					{
						name: "Coding",
						tags: [],
						sizes: [],
						risks: [],
						routes: [{ executor: "codex", model: modelRef }],
					},
				],
			},
		},
		{
			"dispatcherHealth.list": {
				data: [
					{
						running: true,
						stale: false,
						observedAt: "2026-12-01T00:00:00Z",
						executor: "any-local",
						machineName: "Example Mac",
						duty: { providers: [{ id: gatewayId, connected: true }] },
					},
				],
			},
			"dispatcherHealth.getProviderKeySpend": {
				providers: [],
				checks: [
					{
						providerId: gatewayId,
						checkedAt: "2026-12-02T00:33:00.000Z",
						ok: false,
					},
				],
			},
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
			"tedis.list": {
				data: [
					{
						id: "tedi-id",
						name: "Scout",
						primaryModel: { ref: modelRef, label: "Example model" },
					},
				],
				pagination: { hasMore: false },
			},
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
		},
		gatewayId,
	);
	await get('[role="dialog"] [role="tab"][aria-selected="true"]', "Usage");
	await get('[role="dialog"] h2', gateway.name);
	await click('[role="dialog"] button[aria-label="Close"]');
	await vi.waitFor(() => {
		const row = 'ul[aria-label="Yours"] li';
		expect(find(`${row} time`)?.getAttribute("datetime")).toBe(
			"2026-12-02T00:33:00.000Z",
		);
	});
	await providerAction(gateway.name, "Remove…");
	const remove = await get<HTMLButtonElement>(
		'[role="alertdialog"] button',
		"Remove provider and key",
	);
	const uses = [
		"New chats start with: Team chat model. New chats that start on it stop and say so until someone chooses another model.",
		"Tedi Scout: Example model. It stops and says so until someone chooses another model.",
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
});

it("puts an added key in Yours, and moving it passes only numbered providers", async () => {
	let saved: OrganizationRunnerPolicy | undefined;
	const { codex, "workers-ai": workersAi } = platformRunnerPolicy.providers!;
	await renderApp(
		{
			...runnerPolicy({
				"workers-ai": workersAi!,
				codex: codex!,
				[gatewayId]: gateway,
			}),
			sourceOrder: ["workers-ai", "codex", gatewayId],
		},
		{
			"dispatcherHealth.list": { data: [] },
			"dispatcherHealth.setRunnerPolicy": ({
				policy,
			}: {
				policy: OrganizationRunnerPolicy;
			}) => {
				saved = policy;
				return { revision: 2, policy };
			},
		},
	);
	await get('ul[aria-label="Yours"] button[aria-label^="2. "]');
	await get('ul[aria-label="Included with Tedix"] button[aria-label^="1. "]');
	expect(host.textContent).toContain("Available to set up (1)");
	expect(find(`button[aria-label="Enable ${codex!.name}"]`)).toBeUndefined();
	await providerAction(gateway.name, "Move up");
	await vi.waitFor(() =>
		expect(saved?.sourceOrder).toEqual([gatewayId, "workers-ai", "codex"]),
	);
});

it("does not save a listed model and keeps a new id until the save succeeds", async () => {
	const pending = Promise.withResolvers<void>();
	const save = vi.fn(
		async ({ policy }: { policy: OrganizationRunnerPolicy }) => {
			await pending.promise;
			return { revision: 2, policy };
		},
	);
	save.mockRejectedValueOnce(new Error("save failed"));
	await renderApp(
		runnerPolicy({ [gatewayId]: gateway }),
		{
			"dispatcherHealth.setRunnerPolicy": save,
		},
		gatewayId,
	);
	await click('[role="tab"]', "Models");
	const input = await get<HTMLInputElement>(
		'input[placeholder="Add a model by id"]',
	);
	const form = input.form!;
	const add = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
	const submit = () =>
		act(async () => {
			add.click();
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	await changeInput(input, " openai/example-model ");
	await submit();
	expect(save).not.toHaveBeenCalled();
	expect(input.value).toBe(" openai/example-model ");

	await changeInput(input, "openai/custom-model");
	await submit();
	await vi.waitFor(() => expect(host.textContent).toContain("save failed"));
	expect(input.value).toBe("openai/custom-model");

	await submit();
	expect(save).toHaveBeenCalledTimes(2);
	expect(input.value).toBe("openai/custom-model");
	await act(async () => pending.resolve());
	expect(input.value).toBe("");
	expect(form.closest('[role="tabpanel"]')?.textContent).toContain(
		"openai/custom-model",
	);
});

it("refreshes models up to the provider limit and reports what was left out", async () => {
	const policy = runnerPolicy({
		[gatewayId]: {
			...gateway,
			models: { "openai/existing": { goodAt: "Coding" } },
		},
	});
	const listed = Array.from({ length: 500 }, (_, i) => `openai/model-${i}`);
	const getRunnerPolicy = { current: { revision: 1, policy } };
	const save = vi.fn(({ policy }: { policy: OrganizationRunnerPolicy }) => {
		getRunnerPolicy.current = { revision: 2, policy };
		return getRunnerPolicy.current;
	});
	await renderApp(
		policy,
		{
			"dispatcherHealth.getRunnerPolicy": getRunnerPolicy,
			"dispatcherHealth.setRunnerPolicy": save,
			"dispatcherHealth.testRunnerGateway": {
				status: "unreachable",
				models: listed,
				call: { model: "openai/retired", error: "HTTP 404" },
			},
		},
		gatewayId,
	);
	await click('[role="tab"]', "Models");
	await click("button:not(:disabled)", "Refresh models");
	await vi.waitFor(() => {
		expect(document.body.textContent).toContain("Added 499 models");
		expect(document.body.textContent).toContain("1 model left out");
	});
	const savedModels =
		save.mock.calls[0]![0].policy.providers![gatewayId]!.models;
	expect(Object.keys(savedModels)).toHaveLength(500);
	expect(savedModels["openai/existing"]).toEqual({ goodAt: "Coding" });
	expect(
		Object.values(savedModels).filter((model) => model.hidden),
	).toHaveLength(499);

	await click("button:not(:disabled)", "Refresh models");
	await vi.waitFor(() => {
		expect(document.body.textContent).toContain("1 model left out");
		expect(document.body.textContent).not.toContain("Added 499 models");
	});
	expect(save).toHaveBeenCalledTimes(1);
});

it("reflects a successful gateway test in the provider list without a model catalog", async () => {
	let reads = 0;
	await renderApp(runnerPolicy({ [gatewayId]: gateway }), {
		"dispatcherHealth.testRunnerGateway": {
			status: "ok",
			models: [],
			call: { ok: true, model: "openai/answering" },
		},
		// The failed daily check is replaced by the result the test stored.
		"dispatcherHealth.getProviderKeySpend": () => ({
			providers: [],
			checks: [
				reads++
					? {
							providerId: gatewayId,
							checkedAt: "2026-12-29T09:00:00.000Z",
							ok: true,
						}
					: {
							providerId: gatewayId,
							checkedAt: "2026-12-29T00:33:00.000Z",
							ok: false,
						},
			],
		}),
	});
	await providerAction(gateway.name, "Test connection");
	await vi.waitFor(() =>
		expect(
			document.querySelector('button[aria-label$="Example gateway: details"]')
				?.textContent,
		).toContain("Working"),
	);
});

it("keeps an off gateway off when Test connection passes", async () => {
	const save = vi.fn(({ policy }: { policy: OrganizationRunnerPolicy }) => ({
		revision: 2,
		policy,
	}));
	await renderApp(
		runnerPolicy({ [gatewayId]: { ...gateway, enabled: false, models: {} } }),
		{
			"dispatcherHealth.setRunnerPolicy": save,
			"dispatcherHealth.testRunnerGateway": {
				status: "ok",
				models: ["openai/answering"],
				call: { ok: true, model: "openai/answering" },
			},
		},
	);
	await providerAction(gateway.name, "Test connection");
	await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
	const saved = save.mock.calls[0]![0].policy.providers![gatewayId]!;
	expect(saved.enabled).toBe(false);
	expect(Object.keys(saved.models)).toEqual(["openai/answering"]);
});

it("shows thousands separators for call counts on the Usage tab", () => {
	const host = document.createElement("div");
	host.innerHTML = renderToStaticMarkup(
		<UsageTab
			provider={bedrock}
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
	expect(host.textContent).toContain("12,000");
	expect(
		host.querySelector('[role="img"]')?.getAttribute("aria-label"),
	).toContain("Dec 1, 2026");
	expect(host.textContent).toContain("Dec 1, 2026");
	expect(host.textContent).not.toContain("2026-12-01");
});

it("explains a failed spend read in the provider row and retries without opening details", async () => {
	const reason = "Spend service is temporarily unavailable.";
	const loadSpend = vi
		.fn()
		.mockRejectedValueOnce(new Error(reason))
		.mockResolvedValueOnce({ providers: [] });
	await renderApp(runnerPolicy({ [bedrockId]: bedrock }), {
		"dispatcherHealth.getProviderKeySpend": loadSpend,
		"routingMode.get": { canEdit: false },
	});
	const retry = await get(
		'button[aria-label="Retry loading spend for Bedrock US"]',
	);
	const row = retry.closest("li")!;
	expect(row.querySelector(`[title="${reason}"]`)).not.toBeNull();

	await act(async () => retry.click());
	await vi.waitFor(() => expect(row.textContent).toContain("$0.00"));
	expect(loadSpend).toHaveBeenCalledTimes(2);
	expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("offers Retry on the Overview tab when the spend read fails", async () => {
	const refetch = vi.fn();
	await render(
		<OverviewTab
			id={bedrockId}
			provider={bedrock}
			live={undefined}
			spend={undefined}
			spendState={{
				isPending: false,
				isError: true,
				error: new Error("Spend service is temporarily unavailable."),
				isFetching: false,
				refetch,
			}}
			keyHint={{ state: "loading" }}
			test={null}
			canEdit={false}
			busy={false}
			catalog={[]}
			onEfforts={vi.fn()}
			onAddModels={vi.fn()}
		/>,
	);
	await click("button", "Try again");
	expect(refetch).toHaveBeenCalledTimes(1);
});

it("shows the spend error in the Usage tab and allows retrying", async () => {
	const spend = vi
		.fn()
		.mockRejectedValueOnce(new Error("spend unavailable"))
		.mockResolvedValue({ providers: [] });
	await renderApp(
		runnerPolicy({ [gatewayId]: gateway }),
		{
			"dispatcherHealth.getProviderKeySpend": spend,
		},
		gatewayId,
	);
	const error = '[role="dialog"] [data-slot="load-error"]';
	await click(`${error} button`, "Details");
	expect(find(error)?.textContent).toContain("spend unavailable");
	await click(`${error} button`, "Try again");
	await vi.waitFor(() => {
		expect(spend).toHaveBeenCalledTimes(2);
		expect(find(error)).toBeUndefined();
	});
});

it("tells the person when a provider link names a provider the organization does not have", async () => {
	await renderApp(
		runnerPolicy({ [gatewayId]: gateway }),
		{
			"routingMode.get": { canEdit: false },
		},
		"nope",
	);
	await vi.waitFor(() => {
		expect(host.textContent).toContain(
			"That provider is not in this organization's list",
		);
	});
	expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("a failed key setup saves nothing, and correcting it in the same form adds one provider", async () => {
	const first = { ...bedrock, monthlySpendLimitUsd: 12 };
	let policy = runnerPolicy({ [bedrockId]: first });
	let revision = 1;
	const euModel = "eu.amazon.nova-micro-v1:0";
	const setSecret = vi.fn((secret: { name: string }) => ({ id: secret.name }));
	const deleteSecret = vi.fn(() => ({ success: true }));
	const testKey = vi
		.fn(() => ({
			ok: true,
			status: "ok",
			model: euModel,
			accountId: bedrock.apiKey.accountId,
		}))
		.mockReturnValueOnce({
			ok: false,
			status: "auth_failed",
			model: euModel,
			accountId: bedrock.apiKey.accountId,
		});
	await renderApp(policy, {
		"dispatcherHealth.getRunnerPolicy": () => ({
			current: { revision, policy },
		}),
		"dispatcherHealth.setRunnerPolicy": (input: {
			policy: OrganizationRunnerPolicy;
		}) => {
			policy = input.policy;
			return { revision: ++revision, policy };
		},
		"dispatcherHealth.testProviderKey": testKey,
		"userSettings.getContext": adminContext,
		"routingMode.get": { canEdit: false },
		"secrets.set": setSecret,
		"secrets.delete": deleteSecret,
	});
	await click("button", "Add provider");
	await click('[role="menuitem"] span', "Your key");
	await click('button[aria-label="Provider"]');
	await click('[role="option"]', "Amazon Bedrock");
	await get('input[aria-label="Region"]');
	for (const [label, value] of [
		["Name", "Bedrock Europe"],
		["Region", "eu-west-1"],
		["Access key ID", "TESTACCESSKEYID0001"],
		["Secret access key", "rejected-secret"],
	] as const) {
		await enter(label, value);
	}
	await submit();
	await vi.waitFor(() =>
		expect(document.body.textContent).toContain("Key not saved"),
	);
	expect(input("Secret access key").value).toBe("");
	expect(revision).toBe(1);
	expect(deleteSecret).toHaveBeenCalledExactlyOnceWith({
		organizationId: "org-test",
		secretId: setSecret.mock.calls[0]![0].name,
	});

	await enter("Secret access key", "corrected-secret");
	await submit();
	await vi.waitFor(() => expect(revision).toBe(2));
	expect(policy.providers?.[bedrockId]).toEqual(first);
	const added = Object.values(policy.providers ?? {}).filter(
		(provider) => provider.name === "Bedrock Europe",
	);
	expect(added).toHaveLength(1);
	const [second] = added;
	expect(second?.enabled).toBe(true);
	expect(second).toMatchObject({
		apiKey: { region: "eu-west-1", accountId: first.apiKey.accountId },
		models: { [euModel]: {} },
	});
	const ref = second?.apiKey?.secretRef;
	expect(ref).toBeTruthy();
	expect(ref).not.toBe(first.apiKey.secretRef);
	expect(setSecret).toHaveBeenLastCalledWith({
		organizationId: "org-test",
		name: ref,
		value: "TESTACCESSKEYID0001:corrected-secret",
	});
	expect(testKey).toHaveBeenLastCalledWith(
		expect.objectContaining({
			apiKey: expect.objectContaining({ secretRef: ref }),
		}),
	);
});

async function openKeyOverview(
	role: "admin" | "member",
	listSecrets: () => unknown,
) {
	await renderApp(
		runnerPolicy({ [bedrockId]: bedrock }),
		{
			"routingMode.get": { canEdit: role === "admin" },
			"userSettings.getContext": {
				...adminContext,
				authority: { ...adminContext.authority, role },
			},
			"secrets.list": listSecrets,
		},
		bedrockId,
	);
	await click('[role="dialog"] [role="tab"]', "Overview");
	const label = await get('[role="dialog"] dt', "Key");
	return label.nextElementSibling!;
}

it("does not fetch secret hints for members", async () => {
	const listSecrets = vi.fn(() => ({
		data: [{ name: bedrock.apiKey.secretRef, hint: "…abcd" }],
	}));
	const fact = await openKeyOverview("member", listSecrets);
	expect(fact.textContent).toContain("Only owners and admins see the hint");
	expect(listSecrets).not.toHaveBeenCalled();
	expect(find("button", "Replace key")).toBeUndefined();
});

it("lets an admin retry a failed key hint load", async () => {
	const listSecrets = vi
		.fn()
		.mockRejectedValueOnce(new Error("Could not list secrets"))
		.mockResolvedValue({ data: [{ name: "US_KEY", hint: "…abcd" }] });
	const fact = await openKeyOverview("admin", listSecrets);
	await click('[role="dialog"] button', "Try again");
	await vi.waitFor(() => expect(fact.textContent).toContain("…abcd"));
	expect(listSecrets).toHaveBeenCalledTimes(2);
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
	const organizationUpdates: unknown[] = [];
	let serverRevision = 1;
	const sentRevisions: number[] = [];
	const isGateway = mode !== "replace key";
	const name = isGateway ? gateway.name : "Anthropic";
	const providerId = isGateway ? "gateway/example-gateway" : "key/anthropic";
	const provider = isGateway
		? {
				...gateway,
				enabled,
				models: {},
				gateway: { ...gateway.gateway, keySecretRef: "PROVIDER_OLD_KEY" },
			}
		: {
				kind: "api_key" as const,
				name,
				enabled,
				billing: "Your own key",
				efforts: [],
				models: {},
				apiKey: { vendor: "anthropic" as const, secretRef: "PROVIDER_OLD_KEY" },
			};
	let policy = runnerPolicy(
		mode === "add gateway" ? {} : { [providerId]: provider },
	);
	let stored =
		mode === "add gateway"
			? []
			: [{ id: "secret-old", name: "PROVIDER_OLD_KEY", hint: "…old1" }];
	await renderApp(policy, {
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
		"userSettings.getContext": adminContext,
		"organizations.get": {
			id: "org-test",
			metadata: { chatModels: { hiddenRefs: ["cloudflare/auto"], order: [] } },
		},
		"organizations.update": (input: unknown) => {
			organizationUpdates.push(input);
			return {};
		},
		"modelCatalog.list": {
			models: [
				{
					ref: "gateway/example-gateway/example",
					label: "Example model",
					payer: "tenant",
					allowed: true,
					selectable: true,
				},
			],
		},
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
	});
	if (mode === "add gateway") {
		await click("button", "Add provider");
		await click('[role="menuitem"] span', "Your gateway");
		await get('input[aria-label="Name"]');
		await enter("Name", name);
		await enter("Address", gateway.gateway.baseUrl);
	} else {
		await providerAction(name, "Replace key");
	}
	await get('input[aria-label="API key"]');
	await enter("API key", "sk-ant-new-value");
	await submit();
	await vi.waitFor(() =>
		expect(document.body.textContent).toMatch(
			/The key works and is saved|Key not (saved|replaced)|Not saved|Revision conflict/,
		),
	);
	if (mode === "add gateway" && test.ok) {
		await click('[role="dialog"] button', "Done");
		await get("button", "Keep as it is");
		await click("button", "Start with it");
		await vi.waitFor(() =>
			expect(find("button", "Keep as it is")).toBeUndefined(),
		);
		const defaultRef = "gateway/example-gateway/example";
		expect(organizationUpdates).toEqual([
			{
				organizationId: "org-test",
				metadata: {
					chatModels: {
						hiddenRefs: ["cloudflare/auto"],
						order: [],
						defaultRef,
						defaultOwnRef: defaultRef,
					},
				},
			},
		]);
	}
	return {
		sentRevisions,
		provider: policy.providers?.[providerId],
		secrets: stored.map((s) => s.name),
		text: document.body.textContent ?? "",
	};
}

it("keeps the working key and provider on when a replacement key fails its test", async () => {
	const { provider, secrets, sentRevisions } = await saveProviderKey({
		ok: false,
		error: "Invalid key",
	});
	expect(sentRevisions).toEqual([]);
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
		const { provider, secrets } = await saveProviderKey(
			{ ok: true, model: "example-model" },
			{ mode, enabled },
		);
		expect(provider?.enabled).toBe(enabled);
		const gateway = provider?.gateway;
		const ref =
			gateway?.type === "openai-compatible"
				? gateway.keySecretRef
				: provider?.apiKey?.secretRef;
		expect(ref).toBeTruthy();
		expect(ref).not.toBe("PROVIDER_OLD_KEY");
		expect(secrets).toEqual([ref]);
	},
);

it.each([true, false])(
	"adds a gateway, on, only when its test passes (%s)",
	async (ok) => {
		const { provider, secrets } = await saveProviderKey(
			{ ok, model: "example-model" },
			{ mode: "add gateway" },
		);
		expect(provider?.enabled).toBe(ok ? true : undefined);
		expect(secrets).toHaveLength(ok ? 1 : 0);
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

it("opens the selected provider's spend limit and blocks out-of-range edits", async () => {
	const save = vi.fn();
	await renderApp(
		runnerPolicy({
			[bedrockId]: { ...bedrock, monthlySpendLimitUsd: 50 },
			"key/aws-bedrock-2": {
				...bedrock,
				name: "Bedrock Europe",
				apiKey: { ...bedrock.apiKey, secretRef: "EU_KEY" },
				monthlySpendLimitUsd: 20,
			},
		}),
		{
			"userSettings.getContext": adminContext,
			"dispatcherHealth.setRunnerPolicy": save,
		},
	);
	const openLimit = async (name: string) => {
		await providerAction(name, "Set monthly spending limit…");
		return get<HTMLInputElement>('[role="dialog"] input[inputmode="decimal"]');
	};
	const field = await openLimit("Bedrock US");
	expect(field.value).toBe("50");
	const submit = await get<HTMLButtonElement>(
		'[role="dialog"] button[type="submit"]',
	);
	expect(submit.disabled).toBe(true);
	for (const invalid of ["-5", "10000001"]) {
		await changeInput(field, invalid);
		expect(submit.disabled).toBe(true);
		expect(field.getAttribute("aria-invalid")).toBe("true");
		const message = document.getElementById(
			field.getAttribute("aria-describedby")!,
		);
		expect(message?.textContent?.trim()).toBeTruthy();
	}
	expect(save).not.toHaveBeenCalled();
	await click('[role="dialog"] button', "Cancel");
	await vi.waitFor(() => expect(find('[role="dialog"]')).toBeUndefined());
	expect((await openLimit("Bedrock Europe")).value).toBe("20");
});

it("drops hidden rows from the bulk selection when the search changes", async () => {
	const { ModelsTab } = await import("./coding-models-models-tab");
	const onHidden = vi.fn();
	const provider = {
		...gateway,
		models: { "alpha-one": {}, "alpha-two": {}, "beta-one": {} },
	};
	await render(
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
	);
	await click('[aria-label="Select alpha-one"]');
	await click('[aria-label="Select alpha-two"]');
	expect(find("button", "Turn off")).toBeDefined();
	await enter("Search Example gateway models", "beta");
	expect(find("button", "Turn off")).toBeUndefined();

	await click('[aria-label="Select beta-one"]');
	await click("button", "Turn off");
	expect(onHidden).toHaveBeenCalledExactlyOnceWith(["beta-one"], true);
});

it("shows a skeleton while models.dev loads and a Retry that refetches it after a failure", async () => {
	const { ModelsTab } = await import("./coding-models-models-tab");
	const refetch = vi.fn();
	const props = {
		provider: gateway,
		live: undefined,
		catalog: [],
		canEdit: true,
		busy: false,
		onHidden: vi.fn(),
		onGoodAt: vi.fn(),
		onLimitsAndPrices: vi.fn(),
		onAddModels: vi.fn(),
	};
	await render(
		<ModelsTab
			{...props}
			catalogState={
				{ isPending: true, isError: false, isFetching: true, refetch } as never
			}
		/>,
	);
	expect(find('[data-slot="skeleton"]')).toBeDefined();
	expect(find("button", "Try again")).toBeUndefined();

	await render(
		<ModelsTab
			{...props}
			catalogState={
				{ isPending: false, isError: true, isFetching: false, refetch } as never
			}
		/>,
	);
	expect(find('[data-slot="skeleton"]')).toBeUndefined();
	await click("button", "Try again");
	expect(refetch).toHaveBeenCalledOnce();
});
