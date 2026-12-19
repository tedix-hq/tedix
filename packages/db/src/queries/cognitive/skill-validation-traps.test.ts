import { describe, expect, it } from "vite-plus/test";
import {
	type SkillValidationInput,
	validateSkillInput,
	warnFactoryIdLiterals,
} from "./skill-validation";
import { validateWorkflowSource } from "./workflow-source-validation";

const workflowPath = "scripts/workflow.ts";
const workflow = "export default { async run(event, step) { return 1; } };";
const issueCodes = (issues: ReadonlyArray<{ code: string }>) =>
	issues.map(({ code }) => code);
const workflowCodes = (source: string) =>
	issueCodes(
		validateWorkflowSource(source, workflowPath, { mcp: {}, network: false }),
	);

// These validation paths do not look up app or tool rows.
const validateSkill = (input: SkillValidationInput) =>
	validateSkillInput({} as never, {
		title: "Probe Skill",
		summary: "probe",
		toolSlugs: ["list_skills"],
		...input,
	});

const scheduledSkill = (cron: string, executionKind = "deterministic") => `---
capabilities:
  schedule:
    cron: "${cron}"
    executionKind: ${executionKind}
---
Body.`;

describe("skill input validation traps", () => {
	it("accepts a title whose separator falls at the slug truncation boundary", async () => {
		const result = await validateSkill({
			title: `${"a".repeat(63)} second word`,
			content: "Instructions for the skill.",
		});
		expect(result.valid).toBe(true);
	});

	it("recognizes gateway platform namespaces without app rows", async () => {
		const { warnings } = await validateSkill({
			content: `---
capabilities:
  mcp:
    os: [list_records]
    work: [list_records]
---
Body.`,
		});
		expect(
			issueCodes(warnings).filter((code) =>
				code.startsWith("SKILL_CAPABILITY_"),
			),
		).toEqual([]);
	});

	it("warns when frontmatter is invalid YAML instead of silently dropping it", async () => {
		const { warnings } = await validateSkill({
			content: "---\nname: x\ndescription: a: b\n---\nBody.",
		});
		expect(issueCodes(warnings)).toContain("SKILL_FRONTMATTER_INVALID_YAML");
	});
});

describe("skill schedule validation", () => {
	it("rejects a cron the scheduler cannot parse and explains supported syntax", async () => {
		const { errors } = await validateSkill({
			content: scheduledSkill("MON * * * *"),
		});
		expect(errors).toContainEqual(
			expect.objectContaining({
				code: "SKILL_SCHEDULE_INVALID",
				message: expect.stringContaining("Supported cron syntax"),
			}),
		);
	});

	it("accepts a daily stepped range and warns that projection requires an active skill", async () => {
		const { errors, warnings } = await validateSkill({
			content: scheduledSkill("0-59/5 * * * *"),
			files: { [workflowPath]: workflow },
		});
		expect(errors).toEqual([]);
		expect(issueCodes(warnings)).toContain(
			"SKILL_SCHEDULE_PROJECTED_WHEN_ACTIVE",
		);
		expect(issueCodes(warnings)).not.toContain(
			"SKILL_SCHEDULE_LESS_THAN_DAILY",
		);
	});

	it.each(["0 9 * * 1-5", "0 6 */2 * *"])(
		"accepts %s but warns that it skips days",
		async (cron) => {
			const { errors, warnings } = await validateSkill({
				content: scheduledSkill(cron),
			});
			expect(errors).toEqual([]);
			expect(issueCodes(warnings)).toContain("SKILL_SCHEDULE_LESS_THAN_DAILY");
		},
	);

	const validateInferenceWorkflow = (source: string) =>
		validateSkill({
			content: scheduledSkill("0 9 * * *", "inference"),
			files: { [workflowPath]: source },
		});

	it("rejects inference workflows with eligibility mentioned but not exported", async () => {
		const { errors } = await validateInferenceWorkflow(`export default {
  async run(event, step) {
    /* async eligibility() {} */
    const hint = "eligibility(event, step, env)";
    const helper = { eligibility() {} };
    return 1;
  }
};`);
		expect(errors).toContainEqual(
			expect.objectContaining({
				code: "BACKGROUND_ELIGIBILITY_REQUIRED",
				path: `files["${workflowPath}"]`,
			}),
		);
	});

	it("accepts eligibility on a workflow exported by identifier", async () => {
		const { errors } = await validateInferenceWorkflow(`
const workflow = {
  async eligibility(event, step, env) { return {}; },
  run: async (event, step) => 1,
};
export default workflow;`);
		expect(errors).toEqual([]);
	});

	it("accepts eligibility supplied through a spread", async () => {
		const { errors } = await validateInferenceWorkflow(`
const hooks = { async eligibility(event, step, env) { return {}; } };
export default { ...hooks, async run(event, step) { return 1; } };`);
		expect(errors).toEqual([]);
	});
});

describe("workflow source validation traps", () => {
	it("does not treat member calls as ambient globals", () => {
		expect(
			workflowCodes(`export default {
  async run(event, step, env) {
    const out = await step.do("probe", async () => env.MCP.tools.fetch({ url: "https://example.com" }));
    return scope.eval(String(out));
  }
};`),
		).toEqual([]);
	});

	it("allows type-only imports, type-position import(), and commented-out imports", () => {
		expect(
			workflowCodes(`/* import fs from "node:fs"; */
import { type WorkflowEvent } from "cloudflare:workers";
type Inspect = import("node:util").InspectOptions;
export default { async run(event: WorkflowEvent, step) { return 1; } };`),
		).toEqual([]);
	});

	it("accepts generic parameter types containing commas and a trailing parameter comma", () => {
		expect(
			workflowCodes(`export default {
  async run(event: { pairs: Map<string, number> }, step: Step, env: Readonly<Record<string, string>>,) { return 1; }
};`),
		).toEqual([]);
	});

	it.each([
		"event: Record<string, unknown>",
		"event: Record<string, unknown>, step: Step, env: Env, extra: Map<string, number>",
	])("rejects the wrong argument count with generic types: (%s)", (params) => {
		expect(
			workflowCodes(`export default { async run(${params}) { return 1; } };`),
		).toContain("WORKFLOW_RUN_SIGNATURE_INVALID");
	});

	it.each([
		['import("node:fs")', "WORKFLOW_DYNAMIC_IMPORT"],
		['require("node:fs")', "WORKFLOW_RUNTIME_IMPORT_NOT_ALLOWED"],
		['eval("1")', "WORKFLOW_EVAL_OR_FUNCTION"],
		['new Function("return 1")', "WORKFLOW_EVAL_OR_FUNCTION"],
	])("rejects executable %s", (expression, code) => {
		expect(
			workflowCodes(
				`export default { async run(event, step) { return ${expression}; } };`,
			),
		).toContain(code);
	});

	it("rejects a mixed type and runtime import", () => {
		expect(
			workflowCodes(`import { type Foo, bar } from "node:path";\n${workflow}`),
		).toContain("WORKFLOW_RUNTIME_IMPORT_NOT_ALLOWED");
	});

	it("reports illegal module-level return syntax", () => {
		expect(workflowCodes(`return 1;\n${workflow}`)).toContain(
			"WORKFLOW_SOURCE_SYNTAX_ERROR",
		);
	});

	it("flags a fetch that runs at module evaluation inside a top-level block", () => {
		expect(
			workflowCodes(`if (Date.now() > 0) {
  fetch("https://example.com");
}
${workflow}`),
		).toContain("WORKFLOW_TOP_LEVEL_SIDE_EFFECT");
	});

	it("flags a cron step that closes the workflow header early", () => {
		expect(
			workflowCodes(`/* tedix
capabilities:
  schedule:
    cron: "*/5 * * * *"
*/
${workflow}`),
		).toContain("WORKFLOW_HEADER_COMMENT_CLOSED_EARLY");
	});

	it("accepts a range step in the workflow header", () => {
		expect(
			workflowCodes(`/* tedix
capabilities:
  schedule:
    cron: "0-59/5 * * * *"
*/
${workflow}`),
		).toEqual([]);
	});
});

describe("factory UUID warning", () => {
	const projectId = "11111111-1111-4111-8111-111111111111";
	const docsSite = "22222222-2222-4222-8222-222222222222";
	const factory = {
		projectId,
		workspaceId: null,
		objectiveId: null,
		blueprintRevisionId: null,
		ownerTediId: null,
		healthWorkItemId: null,
		output: null,
		resourceIds: { docsSite },
	};

	it.each([
		["project ID in a template", `\`project:${projectId}\``],
		["configured resource ID in a string", `"${docsSite}"`],
	])("warns about a bound %s", (_description, literal) => {
		const warnings = warnFactoryIdLiterals(
			`const binding = ${literal};\n${workflow}`,
			factory,
		);
		expect(issueCodes(warnings)).toEqual(["FACTORY_ID_LITERAL"]);
	});

	it("ignores IDs in comments, unbound IDs, and runtime binding reads", () => {
		const source = `// ${projectId}
const unrelated = "33333333-3333-4333-8333-333333333333";
export default { async run(event, step, env) { return env.__RUN_CONTEXT__.factory; } };`;
		expect(warnFactoryIdLiterals(source, factory)).toEqual([]);
	});
});
