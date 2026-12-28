/** `tedix hooks <name>`: agent-host lifecycle hooks that read the host event on stdin. */
import { isAbsolute } from "node:path";
import { spawn } from "node:child_process";
import { AGENT_IDENTITY_ENV, selfCommand } from "../shared";
import { cliRead, type ReadJson } from "./cli-json-read";
import { PROFILE } from "./hook-identifiers";
import {
	CAPTURE_EVENT_LIMIT,
	type HookDeps,
	hostEvent,
	readBoundedStdin,
} from "./hook-io";
import {
	devinContextOutput,
	devinHookEvent,
	skipInheritedDevinHook,
} from "./devin-event";
import { devinPermissionBlock, recordDevinLaneStep } from "./devin-permission";
import { skipDevinPluginHook } from "./devin-plugin";
import {
	ANTIGRAVITY_HOOKS,
	antigravityHookEvent,
	antigravityHookOutput,
} from "./antigravity-event";
import { OPENCODE_HOOKS, opencodeHookEvent } from "./opencode-event";
import {
	CURSOR_HOOKS,
	cursorHookEvent,
	cursorHookOutput,
} from "./cursor-event";

export const hooksUsage = `Agent-host lifecycle hooks (installed by the Tedix plugin)

  tedix hooks situational-recall PreToolUse: matching brain lessons, advisory only
  tedix hooks session-start   SessionStart: opt-in read-only Tedix preflight
  tedix hooks prompt-context  UserPromptSubmit: selected shared decisions, Work updates
                              and open requests
  tedix hooks capture-stop    Stop: open a decision-capture Interaction and upload
                              the turn and its activity for the request ledger (opt-in)
  tedix hooks capture-reply   UserPromptSubmit: answer it with the user's reply and
                              upload the message for the request ledger (opt-in)
  tedix hooks await-input     Stop/idle: block on the canonical request until an answer or auto reply (opt-in)
  tedix hooks status          Turn boundaries: local turn status, notification and report (opt-in)

The OpenCode plugin runs the same hooks, using
--host opencode and its native ses_ session id. Cursor's hooks.json entries
run them with --host cursor and its conversation id.

Each reads one host event JSON object on stdin and exits 0; await-input exits 2
with the answer on stderr for Claude Code and OpenCode, or prints a Codex Stop
continuation ({"decision":"block","reason":...}). Read hooks never
send or store prompt text. Capture runs only after
tedix setup agents context enable-decision-capture. Status reporting runs
only with ~/.tedix/agent-status.json {"enabled": true} or TEDIX_AGENT_STATUS=1.`;

const EVENT_LIMITS: Record<string, number> = {
	"devin-permission": 4_194_304,
	"situational-recall": 1_048_576,
	"session-start": 1_048_576,
	"prompt-context": 1_048_576,
	"capture-stop": 4_194_304,
	"capture-reply": 4_194_304,
	"await-input": 4_194_304,
	status: 8 * 1024 * 1024,
};

/** Local auth inspection must not wait for another CLI process to start. */
export const readHookCommand: ReadJson = async (
	args,
	timeout,
	input,
	options,
) => {
	// `-w <workspace> [--organization <id>] auth status --json`: hooks run on
	// every tool call, so a second CLI process here costs about 100 MB each time.
	if (
		(args.length === 5 ||
			(args.length === 7 &&
				args[2] === "--organization" &&
				/^[A-Za-z0-9][\w-]{0,63}$/.test(args[3] ?? ""))) &&
		args[0] === "-w" &&
		PROFILE.test(args[1] ?? "") &&
		args.slice(-3).join(" ") === "auth status --json" &&
		input === undefined &&
		(options?.cwd === undefined || options.cwd === process.cwd()) &&
		(!options?.env || options.env === process.env)
	) {
		const [{ readAuthStatus }, { parseOptions }] = await Promise.all([
			import("../auth-resolve"),
			import("../options"),
		]);
		return JSON.parse(
			JSON.stringify(readAuthStatus(parseOptions(args).options)),
		);
	}
	return cliRead(args, timeout, input, options);
};

export async function runHooksCommand(args: string[]): Promise<number> {
	if (skipInheritedDevinHook(args, process.env)) return 0;
	const devin = args[1] === "--host" && args[2] === "devin";
	const plugin = devin && args[3] === "--plugin";
	if (devin && args.length !== (plugin ? 4 : 3)) return 1;
	if (plugin && skipDevinPluginHook(args[0]!, process.env)) return 0;
	if (devin) args = [args[0]!];
	const opencode = args[1] === "--host" && args[2] === "opencode";
	if (opencode) {
		// Fail open like an unknown hook: exit 1 never blocks an OpenCode turn.
		if (args.length !== 3 || !OPENCODE_HOOKS.has(args[0]!)) return 1;
		args = [args[0]!];
	}
	const antigravity = args[1] === "--host" && args[2] === "antigravity";
	if (antigravity) {
		if (args.length !== 3 || !ANTIGRAVITY_HOOKS.has(args[0]!)) return 1;
		args = [args[0]!];
	}
	const cursor = args[1] === "--host" && args[2] === "cursor";
	if (cursor) {
		if (args.length !== 3 || !CURSOR_HOOKS.has(args[0]!)) return 1;
		args = [args[0]!];
	}
	const waitHost =
		args[0] === "await-input" &&
		args[1] === "--host" &&
		(args[2] === "claude-code" || args[2] === "codex") &&
		args.length === 3
			? args[2]
			: undefined;
	if (waitHost) args = [args[0]!];
	const name = args[0];
	if (!name || name === "--help" || name === "-h") {
		console.log(hooksUsage);
		return 0;
	}
	const limit = EVENT_LIMITS[name];
	if (!limit || args.length > 1) {
		console.error(`Unknown hook "${args.join(" ")}". Run tedix hooks --help.`);
		// Exit 1 is a non-blocking error for every host event; 2 would block a prompt.
		return 1;
	}
	let stdin = "";
	try {
		stdin = await readBoundedStdin(limit);
	} catch {
		// An unreadable event is handled like a malformed one below.
		stdin = "\u0000";
	}
	if (name === "devin-permission") {
		const root = process.env.TEDIX_DEVIN_LANE_ROOT;
		if (!devin || !root) return 0;
		let reason: string | undefined;
		try {
			reason = devinPermissionBlock(stdin, root);
		} catch {
			reason = "Devin lane permission check failed";
		}
		recordDevinLaneStep(stdin, reason, process.env.TEDIX_LANE_STEP_LOG);
		if (reason) {
			console.log(JSON.stringify({ decision: "block", reason }));
			return 2;
		}
		return 0;
	}
	let env = process.env;
	if (devin || opencode || cursor || antigravity) {
		try {
			const normalized = devin
				? devinHookEvent(stdin, env)
				: opencode
					? opencodeHookEvent(stdin, env)
					: antigravity
						? antigravityHookEvent(stdin, env)
						: cursorHookEvent(stdin, env);
			stdin = normalized.stdin;
			env = normalized.env;
		} catch {
			return 0;
		}
	}
	let cwd = process.cwd();
	try {
		const event = JSON.parse(stdin);
		if (typeof event.cwd === "string" && isAbsolute(event.cwd)) cwd = event.cwd;
	} catch {}
	env = { ...env, TEDIX_CLI_COMPONENT: `hook:${name}` };
	const deps: HookDeps = {
		env,
		stdin,
		cwd,
		read: (args, timeout, input, options) =>
			readHookCommand(args, timeout, input, { cwd, env, ...options }),
		write: (line) =>
			console.log(
				devin
					? devinContextOutput(line, env.DEVIN_SESSION_ID!)
					: antigravity
						? antigravityHookOutput(line)
						: cursor
							? cursorHookOutput(line)
							: line,
			),
		deferRead: (args, input) => {
			const [command, prefix] = selfCommand();
			const child = spawn(command, [...prefix, ...args], {
				cwd,
				env: { ...env, TEDIX_HOOK_READ: "1" },
				detached: process.platform !== "win32",
				stdio: ["pipe", "ignore", "ignore"],
			});
			child.on("error", () => {});
			child.stdin.on("error", () => {});
			child.stdin.end(input);
			child.unref();
		},
	};
	if (name === "status") {
		try {
			const event = JSON.parse(stdin);
			if (!event || typeof event.session_id !== "string") return 0;
		} catch {
			return 0;
		}
	}
	if (["capture-stop", "capture-reply", "await-input"].includes(name)) {
		const eventEnv = { ...env };
		for (const key of AGENT_IDENTITY_ENV) delete eventEnv[key];
		try {
			hostEvent(stdin, eventEnv, CAPTURE_EVENT_LIMIT, {
				requireIdentity: true,
			});
		} catch {
			return 0;
		}
	}
	if (name === "status") {
		const { runAgentStatus } = await import("./agent-status");
		const { statusLog } = await import("./agent-status-files");
		// Never disturb the host turn: no stdout or stderr, failures go to the local log.
		try {
			await runAgentStatus({ env, stdin, cwd });
		} catch (error) {
			statusLog(
				process.env,
				`agent status failed: ${(error as Error).name}: ${String((error as Error).message).slice(0, 200)}`,
			);
		}
		return 0;
	}
	if (name === "await-input") {
		const { runAwaitInput } = await import("./await-input");
		const { harnessOf } = await import("./agent-status-session");
		const result = await runAwaitInput(deps, { host: waitHost });
		if (result.code === 2 && result.message) {
			const { event } = hostEvent(stdin, env, CAPTURE_EVENT_LIMIT, {
				requireIdentity: true,
			});
			if (harnessOf(event, env) === "codex")
				console.log(
					JSON.stringify({ decision: "block", reason: result.message }),
				);
			else {
				console.error(result.message);
				return 2;
			}
		}
		return 0;
	}
	try {
		if (name === "capture-stop") {
			const { harnessOf } = await import("./agent-status-session");
			const { heartbeatLaneSession } = await import("../lane");
			const { event, session } = hostEvent(deps.stdin, deps.env, limit);
			if (session)
				heartbeatLaneSession(
					`${harnessOf(event, deps.env)}:${session}`,
					deps.env,
				);
		}
		if (name === "situational-recall") {
			const { runSituationalRecall } = await import("./situational-recall");
			await runSituationalRecall(deps);
		} else if (name === "session-start") {
			const { removeOldHookFiles } = await import("./old-files");
			removeOldHookFiles(deps.env);
			const { runSessionStart } = await import("./session-start");
			await runSessionStart(deps);
		} else if (name === "prompt-context") {
			const { runPromptContext } = await import("./prompt-context");
			await runPromptContext(deps);
		} else {
			// The request ledger rides on the same events and opt-in.
			const [capture, ledger, feedback] = await Promise.all([
				import("./decision-capture"),
				import("./request-ledger"),
				import("./session-feedback"),
			]);
			await Promise.all([
				capture.runDecisionCapture(
					name === "capture-stop" ? "stop" : "reply",
					deps,
				),
				ledger.runRequestLedger(
					name === "capture-stop" ? "turn" : "prompt",
					deps,
				),
				feedback.runSessionFeedback(
					name === "capture-stop" ? "turn" : "prompt",
					deps,
				),
			]);
		}
	} catch {
		if (name === "session-start")
			console.error(
				"Tedix preflight failed without changing session authority.",
			);
	}
	return 0;
}
