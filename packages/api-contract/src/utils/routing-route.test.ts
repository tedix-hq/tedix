import { describe, expect, it } from "vite-plus/test";
import { describeOfferedRoute } from "./routing-route";

describe("describeOfferedRoute", () => {
	const route = {
		tool: "thread-host",
		model: "claudeAgent/claude-sonnet-5-5",
		effort: "medium",
	};
	const toolStrengths = "Picks a model per task.";

	it("describes thread-host routes by their own model, not the tool", () => {
		expect(describeOfferedRoute(route, toolStrengths)).toBe(
			"thread-host claude-sonnet-5-5 medium, general coding in one or two areas, tests, API handlers and screens",
		);
		expect(
			describeOfferedRoute(
				{
					tool: "thread-host",
					model: "opencode/azure/gpt-6-luna",
					effort: null,
				},
				toolStrengths,
			),
		).toBe(
			"thread-host gpt-6-luna, quick, small, low-risk edits and checks on Azure credits",
		);
		expect(
			describeOfferedRoute(
				{ tool: "thread-host", model: "codex/gpt-6.2-sol", effort: "low" },
				toolStrengths,
			),
		).toBe("thread-host gpt-6.2-sol low, general coding");
	});

	it("reads the Claude family through a Bedrock region prefix", () => {
		const bedrock = (model: string) =>
			describeOfferedRoute(
				{ tool: "thread-host", model, effort: null },
				toolStrengths,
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
		);
		expect(line).toBe("codex gpt-6.2 medium, General multi-file coding");
	});

	it("lets an owner override win and caps the length", () => {
		expect(describeOfferedRoute(route, "x", "Owner line")).toBe("Owner line");
		expect(
			describeOfferedRoute(
				{ tool: "codex", model: null, effort: null },
				"a".repeat(300),
			).length,
		).toBeLessThanOrEqual(120);
	});
});
