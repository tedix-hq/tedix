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
		const data: Record<string, unknown> = {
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
			mutate: (input: unknown) =>
				void options.mutationFn(input).catch(options.onError),
		};
	},
}));
vi.mock("@/lib/os-query-options", () => ({
	dispatcherHealthQueryOptions: () => ({ queryKey: ["health"] }),
	osQuery: {
		dispatcherHealth: {
			getRunnerPolicy: {
				queryOptions: () => ({ queryKey: ["policy"] }),
				queryKey: () => ["policy"],
			},
			listRunnerPolicyRevisions: { queryKey: () => ["history"] },
		},
		routingMode: { get: { queryOptions: () => ({ queryKey: ["routing"] }) } },
	},
}));
vi.mock("@/lib/api", () => ({
	osApi: { dispatcherHealth: { setRunnerPolicy: mocks.setRunnerPolicy } },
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
		button.textContent?.includes("OpenCode on Azure"),
	)!;
	await act(async () => card.click());
	const show = host.querySelector<HTMLElement>(
		'[aria-label="Show gpt-6-luna for OpenCode on Azure"]',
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
