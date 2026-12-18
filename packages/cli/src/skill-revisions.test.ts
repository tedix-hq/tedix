import { expect, it, spyOn } from "bun:test";
import { parseOptions } from "./options";
import { runSkillCommand } from "./skill";
import type { SkillContext } from "./skill-context";

it("compares the requested revision numbers using their newest observed runs", async () => {
	const { command, options } = parseOptions([
		"-w",
		"connect",
		"skill",
		"revisions",
		"example-skill",
		"--compare",
		"3",
		"4",
		"--json",
	]);
	expect(command).toBe("skill");
	const calls: unknown[] = [];
	const ctx = {
		json: options.json,
		client: {
			runCode: async (source: string) => {
				const result = await new Function("skills", `return (${source})()`)({
					list_skill_workflow_revisions: (input: unknown) => {
						calls.push(input);
						return {
							revisions: [
								{ revision: 4, runId: "run-4-newest" },
								{ revision: 4, runId: "run-4-earlier" },
								{ revision: 3, runId: "run-3" },
							],
						};
					},
					compare_skill_workflow_revisions: (input: unknown) => {
						calls.push(input);
						return {
							changes: { skillDocChanged: true, workflowSourceChanged: false },
						};
					},
				});
				return { result };
			},
		},
	} as SkillContext;
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(await runSkillCommand(options.prompt ?? "", ctx)).toBe(0);
		expect(calls).toEqual([
			{
				slug: "example-skill",
				limit: 200,
				_fields: [
					"revisions.revision",
					"revisions.runId",
					"revisions.lastObservedAt",
					"mayBeTruncated",
				],
			},
			{
				baselineRunId: "run-3",
				candidateRunId: "run-4-newest",
				includeSource: false,
				_fields: ["changes.skillDocChanged", "changes.workflowSourceChanged"],
			},
		]);
		expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({
			provenance: "observed_executed_runs",
			baseline: { revision: 3, runId: "run-3" },
			candidate: { revision: 4, runId: "run-4-newest" },
			changedFiles: ["SKILL.md"],
		});
	} finally {
		stdout.mockRestore();
	}
});
