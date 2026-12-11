import { expect, it, spyOn } from "bun:test";
import { callHomeTool } from "./home-client-code-reads";
import { parseOptions } from "./options";
import { runSkillCommand, type SkillContext } from "./skill";

const hostile =
	'"; throw new Error("escaped"); // ` ${escape()} </script>\u2028\u2029 end';
function execute(source: string, namespace: string, tools: object) {
	expect(source).not.toContain("</script>");
	expect(source).not.toMatch(/[\u2028\u2029]/);
	return new Function(namespace, `return (${source})()`)(tools);
}

it("keeps Home tool arguments as data", async () => {
	const args = { text: hostile };
	const result = await callHomeTool.call(
		{
			callTool: async (name, input) => {
				expect(name).toBe("code");
				return execute(input.code as string, "home", {
					read_home_run: (value: unknown) => value,
				});
			},
		},
		"read_home_run",
		args,
	);
	expect(result).toEqual(args);
});

it("rejects a hostile skill identifier before generating a program", async () => {
	let calls = 0;
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	const ctx = {
		client: {
			runCode: async () => {
				calls++;
			},
		},
		flow: {},
		color: { enabled: false },
	} as unknown as SkillContext;
	try {
		expect(await runSkillCommand(`show ${hostile}`, ctx)).toBe(2);
		expect(calls).toBe(0);
	} finally {
		stderr.mockRestore();
	}
});

it("cancels the requested skill run and keeps the reason as data", async () => {
	const runId = "7150dfae-74ac-46f0-bf27-3429892da514";
	const { command, options } = parseOptions([
		"skill",
		"cancel",
		runId,
		"--reason",
		hostile,
		"--json",
	]);
	expect(command).toBe("skill");
	let status = "running";
	const ctx: SkillContext = {
		client: {
			runCodeWithDestructiveApproval: async (source, reason) => {
				expect(reason).toBe(hostile);
				return execute(source, "flow", {
					cancel: (input: unknown) => {
						expect(input).toEqual({ runId, reason: hostile });
						status = "canceled";
						return { runId, status };
					},
				});
			},
			runCode: async (source) =>
				execute(source, "flow", { status: () => ({ status }) }),
		},
		color: { enabled: false },
		json: options.json,
		workspace: "connect",
		flow: { reason: options.workReason },
	};
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(await runSkillCommand(options.prompt ?? "", ctx)).toBe(0);
		expect(stdout).toHaveBeenLastCalledWith(
			JSON.stringify({ runId, status: "canceled" }),
		);
		expect(await runSkillCommand(`status ${runId}`, ctx)).toBe(2);
		expect(JSON.parse(stdout.mock.lastCall?.[0] ?? "{}")).toMatchObject({
			runId,
			status: "canceled",
		});
	} finally {
		stdout.mockRestore();
	}
});
