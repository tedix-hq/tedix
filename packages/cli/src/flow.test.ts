import { expect, it, spyOn } from "bun:test";
import { runFlowCommand } from "./flow";
import type { FlowContext } from "./flow-context";

const skillId = "11111111-2222-3333-4444-555555555555";
const runId = "run-1";

function context(client: Partial<FlowContext["client"]>): FlowContext {
	return {
		client: {
			runCode: async () => {
				throw new Error("Unexpected read");
			},
			runCodeWithDestructiveApproval: async () => {
				throw new Error("Unexpected write");
			},
			...client,
		},
		color: { enabled: false },
		json: true,
		workspace: "connect",
		flow: {},
	};
}

it("starts an existing skill and prints only the terminal watch result", async () => {
	let polls = 0;
	let elapsed = 0;
	const ctx = context({
		runCodeWithDestructiveApproval: async (source, reason) => {
			expect(source).toContain("flow.run(");
			expect(source).toContain(skillId);
			expect(reason).toContain("existing skill");
			return { result: { run: { skillId, runId } } };
		},
		runCode: async (source) => {
			expect(source).toContain("flow.status(");
			expect(source).toContain(runId);
			return {
				result:
					++polls === 1
						? { state: "RUNNING" }
						: { state: "COMPLETED", output: { count: 2 } },
			};
		},
	});
	ctx.flow = { skill: skillId, watch: 10 };
	ctx.now = () => elapsed;
	ctx.sleep = async (ms) => {
		elapsed += ms;
	};
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(await runFlowCommand("run", ctx)).toBe(0);
		expect(polls).toBe(2);
		expect(stdout.mock.calls).toHaveLength(1);
		expect(JSON.parse(stdout.mock.calls[0]![0])).toEqual({
			runId,
			skillId,
			status: "completed",
			result: { count: 2 },
			error: null,
		});
	} finally {
		stdout.mockRestore();
	}
});

it("reports a failed gateway run as a terminal status with its metadata", async () => {
	const row = {
		status: "failed",
		skillId,
		skillRevision: 4,
		workItemId: "work-1",
		error: "execution failed",
	};
	const ctx = context({
		runCode: async () => {
			throw new Error(`MCP tool error: ${JSON.stringify({ result: row })}`);
		},
	});
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(await runFlowCommand(`status ${runId}`, ctx)).toBe(2);
		expect(JSON.parse(stdout.mock.lastCall?.[0] ?? "{}")).toEqual({
			runId,
			...row,
			result: null,
		});
	} finally {
		stdout.mockRestore();
	}
});

it("reports an active watch timing out with its own exit code", async () => {
	let elapsed = 0;
	const ctx = context({ runCode: async () => ({ status: "running" }) });
	ctx.flow.watch = 1;
	ctx.now = () => elapsed;
	ctx.sleep = async (ms) => {
		elapsed += ms;
	};
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(await runFlowCommand(`status ${runId}`, ctx)).toBe(3);
		expect(JSON.parse(stdout.mock.lastCall?.[0] ?? "{}")).toEqual({
			runId,
			status: "running",
			timedOut: true,
		});
	} finally {
		stdout.mockRestore();
	}
});
