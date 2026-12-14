import { describe, expect, it } from "vite-plus/test";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { managedAgentMemoryRouteAllowed } from "./managed-agent-memory-admission";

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
