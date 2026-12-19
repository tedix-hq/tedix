import { expect, it, spyOn } from "bun:test";
import { runSkillCommand } from "./skill";
import type { SkillContext } from "./skill-context";

const skillId = "11111111-1111-4111-8111-111111111111";

it.each([
	{
		label: "a partial result with a skill ID",
		response: {
			result: { id: skillId },
			partial: true,
			failures: [{ tool: "skills.improve_skills", error: "write failed" }],
		},
		error: "skills.improve_skills: write failed",
	},
	{
		label: "a result without a skill ID",
		response: { result: {} },
		error: "did not return a saved skill ID",
	},
])(
	"fails without printing a success result for $label",
	async ({ response, error }) => {
		const ctx: SkillContext = {
			client: {
				runCode: async () => response,
				runCodeWithDestructiveApproval: async () => {
					throw new Error("Unexpected destructive approval");
				},
			},
			color: { enabled: false },
			json: false,
			workspace: "connect",
			flow: { files: [import.meta.path] },
		};
		const stdout = spyOn(console, "log").mockImplementation(() => {});
		const stderr = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(await runSkillCommand(`edit ${skillId}`, ctx)).toBe(2);
			expect(stdout).not.toHaveBeenCalled();
			expect(stderr.mock.lastCall?.[0]).toContain(error);
		} finally {
			stdout.mockRestore();
			stderr.mockRestore();
		}
	},
);
