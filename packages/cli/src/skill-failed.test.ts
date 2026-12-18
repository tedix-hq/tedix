import { expect, it, spyOn } from "bun:test";
import { parseOptions } from "./options";
import { runSkillCommand } from "./skill";
import type { SkillContext } from "./skill-context";

it("lists only retry candidates and reports unrecovered steps from their current epoch", async () => {
	const candidate = {
		runId: "run-1",
		tediId: "tedi-1",
		skillSlug: "sync",
		executionEpoch: 2,
		restartId: "activity:run-1:2",
	};
	const step = (
		name: string,
		outcome: string,
		attempt = 1,
		executionEpoch = 2,
	) => ({
		name,
		count: 1,
		outcome,
		attempt,
		executionEpoch,
	});
	const skills = {
		list_skill_workflow_retry_candidates: ({ limit }: { limit: number }) => {
			expect(limit).toBe(20);
			return { candidates: [candidate] };
		},
		list_skill_workflow_steps: (input: Record<string, unknown>) => {
			expect(input).toMatchObject({
				runId: candidate.runId,
				tediId: candidate.tediId,
				kind: "attempt",
				includeContent: false,
			});
			return input.offset === 0
				? {
						steps: [
							step("from-old-epoch", "failure", 1, 1),
							step("recovered", "failure"),
						],
						nextOffset: 100,
					}
				: {
						steps: [
							step("recovered", "success", 2),
							step("publish", "failure"),
						],
						nextOffset: null,
					};
		},
	};
	const { command, options } = parseOptions(["skill", "failed", "--json"]);
	expect(command).toBe("skill");
	const ctx: SkillContext = {
		client: {
			runCode: async (source) =>
				new Function("skills", `return (${source})()`)(skills),
			runCodeWithDestructiveApproval: async () => {
				throw new Error("Listing failures must be read-only");
			},
		},
		color: { enabled: false },
		json: options.json,
		workspace: "connect",
		flow: {},
	};
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(await runSkillCommand(options.prompt ?? "", ctx)).toBe(0);
		expect(JSON.parse(stdout.mock.lastCall?.[0] ?? "{}")).toEqual({
			candidates: [{ ...candidate, failedSteps: ["publish"] }],
			restartPath: "Tedix OS run detail → Retry",
		});
	} finally {
		stdout.mockRestore();
	}
});
