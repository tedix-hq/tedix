import { CLAMP_CHILDREN_ENV } from "./utility-clamp";
import { TEST_SIGNIN_ENV } from "./lane-test-signin";
import { AGENT_IDENTITY_ENV } from "./shared";

/** Session variables a coding agent sets for the commands it runs. */
export const AGENT_SESSION_ENV = [
	"CODEX_THREAD_ID",
	"CODEX_SESSION_ID",
	"CLAUDE_CODE_SESSION_ID",
	"CLAUDECODE",
	"DEVIN_SESSION_ID",
	"DEVIN_PROJECT_DIR",
	"OPENCODE_SESSION_ID",
	"CURSOR_CONVERSATION_ID",
	"CURSOR_TRACE_ID",
	"ANTIGRAVITY_CONVERSATION_ID",
] as const;

export function laneChildEnv(env = process.env): NodeJS.ProcessEnv {
	const child = { ...env };
	for (const key of [
		...AGENT_IDENTITY_ENV,
		...AGENT_SESSION_ENV,
		"OPENCODE_LANE_RESUME_SESSION",
		"TEDIX_HOOK_HOST",
		"TEDIX_DEVIN_LANE_ROOT",
		"TEDIX_DEVIN_HEADLESS",
		"TEDIX_LANE_AGENT_STORE",
		// A child started under the clamp keeps it without being told.
		CLAMP_CHILDREN_ENV,
		// Only an admitted lane gets these, through laneTestSignInEnv.
		...Object.values(TEST_SIGNIN_ENV),
	])
		delete child[key];
	return child;
}
