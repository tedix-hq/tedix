import { describe, expect, it } from "bun:test";
import { sessionKeyForHost } from "./lane";
import { readSessionOptions } from "./session-run-options";

it("keeps the transcript alias inside the session and leaves the child command untouched", () => {
	const command = ["tool", "--session-transcript", "child.json", "--help"];
	const { options, command: child } = readSessionOptions(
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
			sessionKeyForHost({
				CODEX_THREAD_ID: "child",
				CLAUDE_CODE_SESSION_ID: "lead",
			}),
		).toBe("codex:child");
		expect(
			sessionKeyForHost({
				TEDIX_AGENT_SESSION: "claude-code:explicit",
				CODEX_THREAD_ID: "child",
			}),
		).toBe("claude-code:explicit");
		expect(() => sessionKeyForHost({})).toThrow("own host session");
	});
});
