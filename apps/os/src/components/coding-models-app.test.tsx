import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { CodingModelsApp } from "./coding-models-app";

const policyWithAzureModel = structuredClone(platformRunnerPolicy);
policyWithAzureModel.providers!["opencode/azure"]!.models["gpt-6-luna"] = {
	goodAt: "quick, small, low-risk edits and checks on Azure credits",
};

const mocks = vi.hoisted(() => ({
	setRunnerPolicy: vi.fn(),
	testRunnerGateway: vi.fn(),
	invalidate: vi.fn(),
	setData: vi.fn(),
	options: null as null | { onError?: (error: unknown) => void },
}));

vi.mock("@tanstack/react-query", () => ({
	useQueryClient: () => ({
		invalidateQueries: mocks.invalidate,
		setQueryData: mocks.setData,
	}),
	useQuery: (options: { queryKey: string[] }) => {
		const data: Record<string, object> = {
			policy: {
				data: {
					current: {
						revision: 7,
						updatedAt: "2026-12-09T10:00:00.000Z",
						updatedBy: "u",
						policy: policyWithAzureModel,
					},
				},
			},
			health: { data: { data: [] } },
			routing: { data: { canEdit: true } },
			catalog: {
				data: {
					version: 3,
					fetchedAt: "2026-12-09T03:29:00.000Z",
					models: [
						{
							provider: "anthropic",
							modelId: "claude-sonnet-9",
							name: "Claude Sonnet 9",
							contextTokens: 1_000_000,
							outputTokens: 64000,
							imageInput: true,
							reasoning: true,
							reasoningEfforts: ["low", "high"],
							inputUsdPerMillion: 3,
							outputUsdPerMillion: 15,
							cacheReadUsdPerMillion: 0.3,
							cacheWriteUsdPerMillion: 3.75,
						},
					],
				},
			},
		};
		return { isPending: false, isError: false, ...data[options.queryKey[0]!] };
	},
	useMutation: (options: {
		mutationFn: (input: unknown) => Promise<unknown>;
		onError?: (error: unknown) => void;
	}) => {
		mocks.options = options;
		return {
			isPending: false,
			mutateAsync: options.mutationFn,
			mutate: (input: unknown) =>
				void options.mutationFn(input).catch(options.onError),
		};
	},
}));
vi.mock("@/lib/os-query-options", () => ({
	dispatcherHealthQueryOptions: () => ({ queryKey: ["health"] }),
	operationalContextQueryOptions: () => ({ queryKey: ["context"] }),
	osQuery: {
		secrets: {
			list: {
				queryOptions: () => ({ queryKey: ["secrets"] }),
				key: () => ["secrets"],
			},
		},
		dispatcherHealth: {
			getProviderKeySpend: {
				queryOptions: () => ({ queryKey: ["spend"] }),
			},
			getRunnerPolicy: {
				queryOptions: () => ({ queryKey: ["policy"] }),
				queryKey: () => ["policy"],
			},
			listRunnerPolicyRevisions: { queryKey: () => ["history"] },
		},
		routingMode: { get: { queryOptions: () => ({ queryKey: ["routing"] }) } },
		modelCatalog: {
			listProviderModels: {
				queryOptions: () => ({ queryKey: ["catalog"] }),
			},
		},
	},
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		dispatcherHealth: {
			setRunnerPolicy: mocks.setRunnerPolicy,
			testRunnerGateway: mocks.testRunnerGateway,
		},
	},
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(() => {
	act(() => root?.unmount());
	host?.remove();
	vi.clearAllMocks();
});

it("hides a model with the current revision and shows a clear conflict message", async () => {
	mocks.setRunnerPolicy.mockRejectedValueOnce({ code: "CONFLICT" });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(<CodingModelsApp />));

	const card = [...host.querySelectorAll("button")].find((button) =>
		button.textContent?.includes("Azure OpenAI"),
	)!;
	await act(async () => card.click());
	const show = host.querySelector<HTMLElement>(
		'[aria-label="Show gpt-6-luna for Azure OpenAI"]',
	)!;
	await act(async () => show.click());

	expect(mocks.setRunnerPolicy).toHaveBeenCalledTimes(1);
	const saved = mocks.setRunnerPolicy.mock.calls[0]![0];
	expect(saved.expectedRevision).toBe(7);
	expect(saved.policy.providers["opencode/azure"].models["gpt-6-luna"]).toEqual(
		{
			goodAt: "quick, small, low-risk edits and checks on Azure credits",
			hidden: true,
		},
	);
	expect(saved.reason).toContain("hid gpt-6-luna");
	await act(async () => {});
	expect(host.textContent).toContain("Someone saved a newer version");
});

it("lists the models.dev models of an Anthropic provider without a code change", async () => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(<CodingModelsApp />));

	const card = [...host.querySelectorAll("button")].find((button) =>
		button.textContent?.includes("Claude"),
	)!;
	await act(async () => card.click());

	expect(host.textContent).toContain("Claude Sonnet 9");
	expect(host.textContent).toContain("1M context");
	expect(host.textContent).toContain("$3 in / $15 out per 1M tokens");
});

it("retests a disabled gateway with its saved model and turns it on only after success", async () => {
	const id = "gateway/example";
	const model = "workers-ai/example";
	const gateway = {
		type: "cloudflare-ai-gateway" as const,
		accountId: "a".repeat(32),
		gatewayId: "example",
		tokenSecretRef: "EXAMPLE_GATEWAY",
	};
	policyWithAzureModel.providers![id] = {
		name: "Example gateway",
		kind: "gateway",
		enabled: false,
		gateway,
		models: { [model]: {} },
		billing: "Gateway",
		efforts: [],
	};
	mocks.testRunnerGateway
		.mockResolvedValueOnce({
			status: "unreachable",
			models: [],
			call: { ok: false, model },
		})
		.mockResolvedValueOnce({
			status: "ok",
			models: [],
			call: { ok: true, model },
		});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(<CodingModelsApp />));
	const button = (label: string) =>
		[...host.querySelectorAll("button")].find((b) =>
			b.textContent?.includes(label),
		)!;
	await act(async () => button("Example gateway").click());
	await act(async () => button("Test and turn on").click());
	expect(mocks.testRunnerGateway).toHaveBeenCalledWith({ gateway, model });
	expect(mocks.setRunnerPolicy).not.toHaveBeenCalled();
	await act(async () => button("Test and turn on").click());
	expect(
		mocks.setRunnerPolicy.mock.calls[0]?.[0].policy.providers[id],
	).toMatchObject({
		enabled: true,
		models: { [model]: {} },
	});
	delete policyWithAzureModel.providers![id];
});
