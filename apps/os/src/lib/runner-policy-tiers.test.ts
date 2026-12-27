import {
	type OrganizationRunnerPolicy,
	platformRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { expect, it } from "vite-plus/test";
import { diffRunnerPolicies } from "./runner-policy-diff";
import {
	moveTierFallbackRoute,
	updateTierProviderCell,
} from "./runner-policy-tiers";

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

it("reports both tier fallback reorders alongside a cell edit", () => {
	const previous: OrganizationRunnerPolicy = {
		...policy,
		routing: {
			...policy.routing,
			rules: ["mechanical", "general"].map((name) => ({
				name,
				tags: [],
				sizes: [],
				risks: [],
				routes: [
					{ executor: "t3", model: "codex/gpt-6.2-sol" },
					{ executor: "t3", model: "claudeAgent/claude-haiku-5-5" },
				],
			})),
		},
	};
	const edited = updateTierProviderCell(previous, "codex", "mechanical", {
		modelSlug: "gpt-6.2-sol",
		effort: "low",
	});
	const reordered = moveTierFallbackRoute(edited, "mechanical", 1, 0);
	const next = moveTierFallbackRoute(reordered, "general", 1, 0);

	expect(diffRunnerPolicies(previous, next)).toEqual([
		"Codex · mechanical: gpt-6.2-sol → gpt-6.2-sol (low)",
		"Changed which model Tedix tries next for mechanical tasks: Codex · gpt-6.2-sol → Claude · claude-haiku-5-5 → Claude · claude-haiku-5-5 → Codex · gpt-6.2-sol",
		"Changed which model Tedix tries next for general tasks: Codex · gpt-6.2-sol → Claude · claude-haiku-5-5 → Claude · claude-haiku-5-5 → Codex · gpt-6.2-sol",
	]);
});
