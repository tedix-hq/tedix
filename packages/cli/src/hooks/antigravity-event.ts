import { laneChildEnv } from "../lane-child-env";
import { isObject, type JsonObject } from "./hook-json";

export const ANTIGRAVITY_HOOKS = new Set(["session-start", "status"]);

export function antigravityHookEvent(raw: string, env: NodeJS.ProcessEnv) {
	const event: unknown = JSON.parse(raw);
	if (!isObject(event)) throw new Error("Invalid Antigravity hook event");
	const id = event.conversationId;
	if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
		throw new Error("Invalid Antigravity conversation id");
	const name =
		typeof event.hookEventName === "string" ? event.hookEventName : "";
	const names: Record<string, string> = {
		PreInvocation: "UserPromptSubmit",
		PostInvocation: "PostToolUse",
	};
	const normalized: JsonObject = {
		...event,
		session_id: id,
		hook_event_name: names[name] ?? name,
		model: event.modelName,
		transcript_path: event.transcriptPath,
	};
	if (name === "Stop" && (event.error || event.terminationReason === "ERROR")) {
		normalized.hook_event_name = "StopFailure";
		normalized.error = event.error || "Antigravity turn failed";
	}
	if (name === "Stop" && event.fullyIdle === false)
		normalized.hook_event_name = "PostToolUse";
	if (typeof event.cwd !== "string" && Array.isArray(event.workspacePaths))
		normalized.cwd = event.workspacePaths[0];
	const hostEnv: NodeJS.ProcessEnv = {
		...laneChildEnv(env),
		TEDIX_HOOK_HOST: "antigravity",
		ANTIGRAVITY_CONVERSATION_ID: id,
	};
	delete hostEnv.CLAUDE_CODE_SESSION_ATTENDED;
	return { env: hostEnv, stdin: JSON.stringify(normalized) };
}

export function antigravityHookOutput(line: string): string {
	try {
		const output: unknown = JSON.parse(line);
		if (isObject(output) && isObject(output.hookSpecificOutput)) {
			const context = output.hookSpecificOutput.additionalContext;
			if (typeof context === "string" && context)
				return JSON.stringify({
					injectSteps: [{ systemMessage: { systemMessage: context } }],
				});
		}
	} catch {}
	return line;
}
