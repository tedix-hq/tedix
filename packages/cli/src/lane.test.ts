import { describe, expect, it } from "bun:test";
import { laneSession } from "./lane";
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
