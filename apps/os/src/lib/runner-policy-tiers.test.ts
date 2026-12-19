import {
	type OrganizationRunnerPolicy,
	platformRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { expect, it } from "vite-plus/test";
import { updateTierProviderCell } from "./runner-policy-tiers";

const policy: OrganizationRunnerPolicy = {
	...platformRunnerPolicy,
	routing: {
		...platformRunnerPolicy.routing,
		tools: {
			t3: {
				strengths: "Runs coding work.",
				menu: [{ difficulty: "mechanical", model: "codex/gpt-6.2-sol" }],
			},
		},
		rules: [
			{
				name: "mechanical",
				tags: [],
				sizes: [],
				risks: [],
				routes: [{ executor: "t3", model: "codex/gpt-6.2-sol" }],
			},
		],
	},
};

it("rejects clearing the last route of a tier without changing the policy", () => {
	const original = structuredClone(policy);
	expect(() =>
		updateTierProviderCell(policy, "codex", "mechanical", null),
	).toThrow(
		"This tier needs at least one route. Add another before removing this one.",
	);
	expect(policy).toEqual(original);
});

it("clears the menu entry and the route once another route is available", () => {
	const withFallback = updateTierProviderCell(
		policy,
		"claudeAgent",
		"mechanical",
		{ modelSlug: "claude-haiku-5-5", effort: null },
	);
	const cleared = updateTierProviderCell(
		withFallback,
		"codex",
		"mechanical",
		null,
	);
	expect(cleared.routing.tools?.t3?.menu?.map(({ model }) => model)).toEqual([
		"claudeAgent/claude-haiku-5-5",
	]);
	expect(cleared.routing.rules[0]?.routes.map(({ model }) => model)).toEqual([
		"claudeAgent/claude-haiku-5-5",
	]);
});
