import { describe, expect, it, spyOn } from "bun:test";
import { parseOptions } from "./options";
import {
	runObserverCommand,
	type ObserverContext,
} from "./repository-observer";

const PROJECT = "170d62e5-ad7d-400c-b895-c4311827b122";
const OBS = "11111111-1111-4111-8111-111111111111";
const LESSON = "22222222-2222-4222-8222-222222222222";

function harness(reply: unknown, extra: Partial<ObserverContext> = {}) {
	const calls: string[] = [];
	const ctx: ObserverContext = {
		client: {
			runCode: async (source: string) => {
				calls.push(source);
				return reply;
			},
		},
		color: { enabled: false },
		json: false,
		project: PROJECT,
		...extra,
	};
	return { calls, ctx };
}

async function run(args: string[], ctx: ObserverContext) {
	const log = spyOn(console, "log").mockImplementation(() => {});
	const err = spyOn(console, "error").mockImplementation(() => {});
	try {
		const code = await runObserverCommand(args, ctx);
		return {
			code,
			out: log.mock.calls.map((c) => c.join(" ")).join("\n"),
			err: err.mock.calls.map((c) => c.join(" ")).join("\n"),
		};
	} finally {
		log.mockRestore();
		err.mockRestore();
	}
}

describe("observer pending", () => {
	it("says so when nothing is pending", async () => {
		const { ctx, calls } = harness([]);
		const result = await run(["pending"], ctx);
		expect(result.code).toBe(0);
		expect(result.out).toContain("no pending observations");
		expect(calls[0]).toContain("repository.list_repository_observations");
		expect(calls[0]).toContain(PROJECT);
	});

	it("lists observation, Work Item and deadline", async () => {
		const { ctx } = harness([
			{
				observationId: OBS,
				workItemId: LESSON,
				deadline: "2026-12-11",
				summary: "push abc",
			},
		]);
		const result = await run(["pending"], ctx);
		expect(result.out).toContain(OBS);
		expect(result.out).toContain(`work ${LESSON}`);
		expect(result.out).toContain("deadline 2026-12-11");
		expect(result.out).toContain("push abc");
	});

	it("rejects a project that is not a uuid", async () => {
		const { ctx, calls } = harness([], { project: "nope" });
		const result = await run(["pending"], ctx);
		expect(result.code).not.toBe(0);
		expect(result.err).toContain("--project must be a uuid");
		expect(calls).toHaveLength(0);
	});
});

describe("observer repair", () => {
	it("prints the run id and sends the paths", async () => {
		const { ctx, calls } = harness(
			{ runId: "run_42", status: "queued" },
			{ paths: ["a.ts"] },
		);
		const result = await run(["repair", OBS, LESSON], ctx);
		expect(result.out).toContain("run run_42");
		expect(calls[0]).toContain("repository.dispatch_repository_repair");
		expect(calls[0]).toContain('"paths":["a.ts"]');
	});

	it("rejects a non-uuid observation", async () => {
		const { ctx, calls } = harness({});
		const result = await run(["repair", "x", LESSON], ctx);
		expect(result.code).not.toBe(0);
		expect(calls).toHaveLength(0);
	});
});

describe("observer options", () => {
	it("parses project and paths for the command", () => {
		const { command, options } = parseOptions([
			"observer",
			"repair",
			OBS,
			LESSON,
			"--path",
			"a.ts",
		]);
		expect(command).toBe("observer");
		expect(options.positionals).toEqual(["repair", OBS, LESSON]);
		expect(options.workPaths).toEqual(["a.ts"]);
	});
});
