import { expect, it, spyOn } from "bun:test";
import { runSkillCommand } from "./skill";
import type { SkillContext } from "./skill-context";

const clearScreen = "\u001b[2J";

it.each([
	{
		command: "list",
		result: { entries: [{ title: `Daily${clearScreen} report` }] },
		text: "Daily report",
	},
	{
		command: "schedule example-skill",
		result: { schedules: [{ lastError: `Schedule${clearScreen} failed` }] },
		text: "last error: Schedule failed",
	},
])(
	"sanitizes skill $command text while preserving JSON values",
	async ({ command, result, text }) => {
		const ctx: SkillContext = {
			color: { enabled: false },
			json: false,
			workspace: "connect",
			flow: {},
			client: {
				runCode: async () => ({ result }),
				runCodeWithDestructiveApproval: async () => {
					throw new Error("Expected a read-only skill command");
				},
			},
		};
		const stdout = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(await runSkillCommand(command, ctx)).toBe(0);
			const output = String(stdout.mock.calls[0]?.[0]);
			expect(output).toContain(text);
			expect(output).not.toContain("\u001b");

			expect(await runSkillCommand(command, { ...ctx, json: true })).toBe(0);
			const json = String(stdout.mock.calls[1]?.[0]);
			expect(json).not.toContain("\u001b");
			expect(JSON.parse(json)).toEqual(result);
		} finally {
			stdout.mockRestore();
		}
	},
);
