import { describe, expect, it } from "bun:test";
import { laneSession } from "./lane";
import { readLaneOptions } from "./lane-run-options";

it("keeps the transcript alias inside the session and leaves the child command untouched", () => {
	const command = ["tool", "--session-transcript", "child.json", "--help"];
	const { options, command: child } = readLaneOptions(
		[
			"run",
			"-w",
			"fixture",
			"--session-transcript",
			"agent.json",
			"--",
			...command,
		],
		undefined,
	);
	expect(options.get("--lane-transcript")).toBe("agent.json");
	expect(child).toEqual(command);
});

describe("lane attribution and dispatch", () => {
	it("uses the child identity instead of its launcher's inherited Claude id", () => {
		expect(
			laneSession({ CODEX_THREAD_ID: "child", CLAUDE_CODE_SESSION_ID: "lead" }),
		).toBe("codex:child");
		expect(
			laneSession({
				TEDIX_AGENT_SESSION: "claude-code:explicit",
				CODEX_THREAD_ID: "child",
			}),
		).toBe("claude-code:explicit");
		expect(() => laneSession({})).toThrow("own host session");
	});
});
