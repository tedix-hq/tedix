/**
 * Opt-in turn-status reporter for local Claude Code and Codex sessions.
 *
 * Records one line of state per session at turn boundaries, raises a local
 * macOS notification when a session needs its owner or fails, and, with a
 * configured CLI profile, reports the change to Tedix through a detached
 * `tedix work agent-session-report` call. It never prints to stdout, prompts, or blocks the host turn.
 */
import { statusDir, statusSettings } from "./agent-status-files";
import {
	recordStatus,
	type StatusDeps,
	supervisorMarker,
} from "./agent-status-record";
import { SESSION_KEY } from "./agent-status-report";
import { consume, harnessOf, transition } from "./agent-status-session";
import { captureOwnsStop } from "./hook-io";
import { isObject } from "./hook-json";

export {
	applyTriagedStop,
	AUTO_CONTINUED_SUFFIX,
	recordAutoContinued,
	type StatusDeps,
	STATUS_HEARTBEAT_MS,
	SUPERVISOR_CONTINUED_SUFFIX,
} from "./agent-status-record";

export const STATUS_EVENT_LIMIT = 8 * 1024 * 1024;

export async function runAgentStatus(deps: StatusDeps): Promise<void> {
	const { env } = deps;
	const raw = deps.stdin;
	if (!raw || raw.length > STATUS_EVENT_LIMIT) return;
	const event: unknown = JSON.parse(raw);
	if (!isObject(event)) return;
	const sessionKey = event.session_id;
	if (typeof sessionKey !== "string" || !SESSION_KEY.test(sessionKey)) return;
	const configured = statusSettings(env, {
		cwd: typeof event.cwd === "string" ? event.cwd : deps.cwd,
		sessionId: sessionKey,
		harness: harnessOf(event, env),
	});
	if (!configured) return;
	// With decision capture on, capture-stop triages and owns Stop: one notification per Stop.
	if (
		event.hook_event_name === "Stop" &&
		(deps.captureOwnsStop ?? captureOwnsStop)(raw, env)
	)
		return;
	const harness = harnessOf(event, env);
	const directory = statusDir(env);
	const supervisorContinued =
		event.hook_event_name === "Stop" &&
		consume(supervisorMarker(directory, harness, sessionKey));
	const outcome = transition(event, { supervisorContinued }, env);
	if (!outcome) return;
	recordStatus(deps, configured, event, harness, sessionKey, outcome);
}
