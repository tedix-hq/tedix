import { expect, test } from "bun:test";
import {
	antigravityHookEvent,
	antigravityHookOutput,
} from "./antigravity-event";

test("Antigravity boundaries keep their native identity and do not inherit another host", () => {
	const event = {
		conversationId: "12345678-1234-1234-1234-123456789abc",
		hookEventName: "PreInvocation",
		cwd: "/workspace",
		modelName: "gemini-4-carbon-medium",
	};
	const normalized = antigravityHookEvent(JSON.stringify(event), {
		TEDIX_AGENT_SESSION: "codex:other",
		CODEX_THREAD_ID: "other",
		CURSOR_TRACE_ID: "other",
		CLAUDE_CODE_SESSION_ATTENDED: "1",
	});
	expect(JSON.parse(normalized.stdin)).toMatchObject({
		session_id: event.conversationId,
		hook_event_name: "UserPromptSubmit",
		cwd: "/workspace",
		model: event.modelName,
	});
	expect(normalized.env.TEDIX_HOOK_HOST).toBe("antigravity");
	expect(normalized.env.TEDIX_AGENT_SESSION).toBeUndefined();
	expect(normalized.env.CODEX_THREAD_ID).toBeUndefined();
	expect(normalized.env.CURSOR_TRACE_ID).toBeUndefined();
	expect(normalized.env.CLAUDE_CODE_SESSION_ATTENDED).toBeUndefined();
	expect(
		JSON.parse(
			antigravityHookEvent(
				JSON.stringify({
					...event,
					hookEventName: "Stop",
					terminationReason: "ERROR",
					error: "failed",
				}),
				{},
			).stdin,
		),
	).toMatchObject({ hook_event_name: "StopFailure", error: "failed" });
	expect(
		JSON.parse(
			antigravityHookEvent(
				JSON.stringify({ ...event, hookEventName: "Stop", fullyIdle: false }),
				{},
			).stdin,
		).hook_event_name,
	).toBe("PostToolUse");
	expect(
		JSON.parse(
			antigravityHookOutput(
				JSON.stringify({
					hookSpecificOutput: { additionalContext: "shared context" },
				}),
			),
		),
	).toEqual({
		injectSteps: [{ systemMessage: { systemMessage: "shared context" } }],
	});
	expect(() => antigravityHookEvent('{"conversationId":""}', {})).toThrow();
});
