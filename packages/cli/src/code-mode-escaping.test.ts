import { expect, it, spyOn } from "bun:test";
import { callHomeTool } from "./home-client-home-api";
import { parseOptions } from "./options";
import { runSkillCommand } from "./skill";
import type { SkillContext } from "./skill-context";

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
	const { options } = parseOptions([
		"skill",
		"cancel",
		runId,
		"--reason",
		hostile,
		"--json",
	]);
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
		expect(await runSkillCommand(`status ${runId}`, ctx)).toBe(2);
		expect(JSON.parse(stdout.mock.lastCall?.[0] ?? "{}")).toMatchObject({
			runId,
			status: "canceled",
		});
	} finally {
		stdout.mockRestore();
	}
});

it("reports reliability for the selected skill as JSON", async () => {
	const slug = "daily-report";
	const report = {
		runCount: 4,
		successRate: 0.75,
		failedSteps: [{ name: "fetch-report", count: 4, failures: 1 }],
		warnings: [],
	};
	const ctx: SkillContext = {
		client: {
			runCodeWithDestructiveApproval: async () => {
				throw new Error("reliability should be read-only");
			},
			runCode: async (source) =>
				execute(source, "skills", {
					get_skill_workflow_reliability: (input: unknown) => {
						expect(input).toEqual({ slug });
						return report;
					},
				}),
		},
		color: { enabled: false },
		json: true,
		workspace: "connect",
		flow: {},
	};
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(await runSkillCommand(`reliability ${slug}`, ctx)).toBe(0);
		expect(JSON.parse(stdout.mock.lastCall?.[0] ?? "{}")).toEqual(report);
	} finally {
		stdout.mockRestore();
	}
});
