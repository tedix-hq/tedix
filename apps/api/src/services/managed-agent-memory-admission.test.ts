import { describe, expect, it, vi } from "vite-plus/test";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	admitManagedAgentMemoryInference,
	managedAgentMemoryRouteAllowed,
} from "./managed-agent-memory-admission";

const mocks = vi.hoisted(() => ({
	admit: vi.fn(),
	policy: vi.fn(),
}));
vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationRunnerPolicy: mocks.policy,
}));
vi.mock("@tedix/db/queries/data-residency", () => ({
	getOrganizationResidencyPolicy: async () => null,
}));
vi.mock("./retrieval-model-admission", () => ({
	admitRetrievalCall: mocks.admit,
	recordRetrievalUsage: vi.fn(),
	retrievalTokenEstimate: (characters: number) => Math.ceil(characters / 3),
}));

describe("managed Agent Memory inference admission", () => {
	it("allows the included Workers AI route when credits and residency permit it", () => {
		expect(
			managedAgentMemoryRouteAllowed(
				{ ...platformRunnerPolicy, tedixCredits: "on" },
				"unrestricted",
			),
		).toBe(true);
	});

	it.each([
		["EU residency", { ...platformRunnerPolicy, tedixCredits: "on" }, "eu"],
		[
			"Tedix credits switched off",
			{ ...platformRunnerPolicy, tedixCredits: "off" },
			"unrestricted",
		],
		[
			"Workers AI disabled",
			{
				...platformRunnerPolicy,
				providers: {
					...platformRunnerPolicy.providers,
					"workers-ai": {
						...platformRunnerPolicy.providers!["workers-ai"]!,
						enabled: false,
					},
				},
			},
			"unrestricted",
		],
	])("bars inference for %s", (_reason, policy, residencyMode) => {
		expect(
			managedAgentMemoryRouteAllowed(
				policy as OrganizationRunnerPolicy,
				residencyMode,
			),
		).toBe(false);
	});

	it("does not use the managed binding when an own Workers AI key pays", () => {
		const policy = {
			...platformRunnerPolicy,
			providers: {
				...platformRunnerPolicy.providers,
				"key/workers-ai": {
					kind: "api_key",
					enabled: true,
					apiKey: { vendor: "workers-ai" },
				},
			},
		} as unknown as OrganizationRunnerPolicy;
		expect(managedAgentMemoryRouteAllowed(policy, "unrestricted")).toBe(false);
	});
});

describe("managed Agent Memory usage admission", () => {
	it("reserves on Tedix's account and enforces the organization's limits", async () => {
		mocks.policy.mockResolvedValue({
			...platformRunnerPolicy,
			tedixCredits: "on",
		});
		mocks.admit.mockResolvedValue({ payer: "tedix", executionId: "e1" });
		await expect(
			admitManagedAgentMemoryInference("org-1", 3_000),
		).resolves.toEqual({ payer: "tedix", executionId: "e1" });
		expect(mocks.admit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: "org-1",
				surface: "agent_memory_index",
				inputTokens: 1_000,
				outputTokens: 1_000,
				tedixAccountOnly: true,
			}),
		);
	});

	it("skips the managed call when a limit or credit check refuses it", async () => {
		mocks.policy.mockResolvedValue({
			...platformRunnerPolicy,
			tedixCredits: "on",
		});
		mocks.admit.mockRejectedValue(new Error("credits exhausted"));
		await expect(
			admitManagedAgentMemoryInference("org-1", 3_000),
		).resolves.toBeNull();
	});
});
