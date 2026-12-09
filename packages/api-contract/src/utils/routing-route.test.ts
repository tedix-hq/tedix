import { describe, expect, it } from "vite-plus/test";
import { platformRunnerPolicy } from "../schemas/runner-policy";
import { describeOfferedRoute } from "./routing-route";
import { routeOffered } from "./runner-providers";

const providers = platformRunnerPolicy.providers!;

describe("describeOfferedRoute", () => {
	const route = {
		tool: "thread-host",
		model: "claudeAgent/claude-sonnet-5-5",
		effort: "medium",
	};
	const toolStrengths = "Picks a model per task.";

	it("describes thread-host routes by their own model, not the tool", () => {
		expect(describeOfferedRoute(route, toolStrengths, providers)).toBe(
			"thread-host claude-sonnet-5-5 medium, general coding in one or two areas, tests, API handlers and screens",
		);
		const withAzure = structuredClone(providers);
		withAzure["opencode/azure"]!.models["gpt-6-luna"] = {
			goodAt: "quick, small, low-risk edits and checks on Azure credits",
		};
		expect(
			describeOfferedRoute(
				{
					tool: "thread-host",
					model: "opencode/azure/gpt-6-luna",
					effort: null,
				},
				toolStrengths,
				withAzure,
			),
		).toBe(
			"thread-host gpt-6-luna, quick, small, low-risk edits and checks on Azure credits",
		);
		expect(
			describeOfferedRoute(
				{ tool: "thread-host", model: "codex/gpt-6.2-sol", effort: "low" },
				toolStrengths,
				providers,
			),
		).toBe("thread-host gpt-6.2-sol low, general coding");
	});

	it("reads the Claude family through a Bedrock region prefix", () => {
		const bedrock = (model: string) =>
			describeOfferedRoute(
				{ tool: "thread-host", model, effort: null },
				toolStrengths,
				providers,
			);
		expect(
			bedrock("opencode/amazon-bedrock/us.anthropic.claude-opus-5-5"),
		).toMatch(
			/^thread-host us\.anthropic\.claude-opus-5-5, hard or risky changes across several areas/,
		);
		expect(
			bedrock("opencode/amazon-bedrock/us.anthropic.claude-haiku-5-5"),
		).toBe(
			"thread-host us.anthropic.claude-haiku-5-5, small edits, wording, docs and simple read-only checks",
		);
	});

	it("keeps one short line and drops dated plan notes", () => {
		const line = describeOfferedRoute(
			{ tool: "codex", model: "gpt-6.2", effort: "medium" },
			"General multi-file coding. Until the Claude plan renews on 6 Dec, prefer claudeAgent/claude-fable-5-2 for hard work and keep the rest cheap.",
			providers,
		);
		expect(line).toBe("codex gpt-6.2 medium, General multi-file coding");
	});

	it("lets an owner override win and caps the length", () => {
		expect(describeOfferedRoute(route, "x", providers, "Owner line")).toBe(
			"Owner line",
		);
		expect(
			describeOfferedRoute(
				{ tool: "codex", model: null, effort: null },
				"a".repeat(300),
				providers,
			).length,
		).toBeLessThanOrEqual(120);
	});

	it("reads the edited good-at line, then the family line, from the policy", () => {
		const edited = structuredClone(providers);
		edited.claudeAgent!.models["claude-sonnet-5-5"] = {
			goodAt: "migrations and schema changes",
		};
		expect(describeOfferedRoute(route, toolStrengths, edited)).toBe(
			"thread-host claude-sonnet-5-5 medium, migrations and schema changes",
		);
		edited.claudeAgent!.families = { sonnet: "family line" };
		delete edited.claudeAgent!.models["claude-sonnet-5-5"];
		expect(describeOfferedRoute(route, toolStrengths, edited)).toBe(
			"thread-host claude-sonnet-5-5 medium, family line",
		);
	});
});

describe("routeOffered", () => {
	it("never offers a hidden model or a disabled provider, but offers unlisted models", () => {
		const edited = structuredClone(providers);
		edited["opencode/amazon-bedrock"]!.models["us.anthropic.claude-opus-5-5"] =
			{ hidden: true };
		const bedrock = (model: string) =>
			routeOffered(edited, {
				tool: "thread-host",
				model: `opencode/amazon-bedrock/${model}`,
			});
		expect(bedrock("us.anthropic.claude-opus-5-5")).toBe(false);
		expect(bedrock("us.anthropic.claude-haiku-5-5")).toBe(true);
		expect(bedrock("brand-new-model")).toBe(true);
		edited.codex!.enabled = false;
		expect(
			routeOffered(edited, { tool: "thread-host", model: "codex/gpt-6.2-sol" }),
		).toBe(false);
		expect(routeOffered(edited, { tool: "codex", model: "gpt-6.1-sol" })).toBe(
			false,
		);
		expect(
			routeOffered(edited, { tool: "thread-host", model: "mystery/model" }),
		).toBe(true);
	});
});
