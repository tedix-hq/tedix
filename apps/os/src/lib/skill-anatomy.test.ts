import { describe, expect, it } from "vite-plus/test";
import { deriveSkillAnatomy } from "./skill-anatomy";
import { recordedStepsByName } from "./skill-anatomy-evidence";

describe("deriveSkillAnatomy", () => {
	it("reads step facts and source positions without treating comments and strings as calls", () => {
		const anatomy = deriveSkillAnatomy({
			content: "## Instructions are secondary when a workflow exists",
			files: {
				"scripts/workflow.ts": [
					'// step.do("comment", callback)',
					`const text = 'step.sleep("string", "1 second")';`,
					"for (const item of items) {",
					"  if (item.ready) {",
					"    await Promise.all([",
					'      step.do(item.id, { timeout: "15 seconds", retries: { limit: 2 }, sensitive: "output" },',
					"        () => env.MCP.storefront.list_orders(), { rollback: undo }),",
					'      step.waitForEvent("ready", { type: "item_ready", timeout: "1 minute" }),',
					"    ]);",
					"  }",
					"}",
				].join("\n"),
			},
			inputSchema: {
				properties: { dryRun: { type: "boolean", description: "Preview" } },
				required: ["dryRun"],
			},
		});

		expect(anatomy.mode).toBe("workflow");
		expect(anatomy.inputs).toEqual([
			{
				name: "dryRun",
				type: "boolean",
				description: "Preview",
				required: true,
			},
		]);
		expect(anatomy.steps).toMatchObject([
			{
				kind: "action",
				label: "List orders in storefront",
				name: null,
				nameExpression: "item.id",
				dynamicName: true,
				line: 6,
				sourcePath: "scripts/workflow.ts",
				repeated: true,
				conditional: true,
				parallel: true,
				hasRollback: true,
				retryLimit: 2,
				timeout: "15 seconds",
				sensitiveOutput: true,
				toolCalls: ["storefront.list_orders"],
			},
			{
				kind: "wait",
				name: "ready",
				eventType: "item_ready",
				timeout: "1 minute",
				line: 8,
			},
		]);
		expect(anatomy.notes).toContain(
			"Steps tagged “only sometimes” run only when the code decides they are needed.",
		);
	});

	it("prefers numbered instructions over headings and retains their markdown line numbers", () => {
		const anatomy = deriveSkillAnatomy({
			content:
				"# Skill\n\n## Outline\n\n1. **Read** the [notes](./notes.md)\n2. `Summarize`",
		});

		expect(anatomy.mode).toBe("instructions");
		expect(anatomy.steps).toMatchObject([
			{
				kind: "instruction",
				label: "Read the notes",
				sourcePath: "SKILL.md",
				line: 5,
			},
			{
				kind: "instruction",
				label: "Summarize",
				sourcePath: "SKILL.md",
				line: 6,
			},
		]);
	});
});

it("aggregates recorded steps only by exact name", () => {
	const evidence = recordedStepsByName([
		{ name: "Import", outcome: "success", durationMs: 3 },
		{ name: "Import", outcome: "failure", durationMs: 7 },
		{ name: "import", outcome: "pending", durationMs: null },
	]);

	expect(evidence.get("Import")).toEqual({
		records: 2,
		outcome: "mixed",
		durationMs: 10,
	});
	expect(evidence.get("import")).toEqual({
		records: 1,
		outcome: "pending",
		durationMs: null,
	});
});
