/**
 * Opt-in turn-status reporter for local Claude Code and Codex sessions.
 *
 * Records one line of state per session at turn boundaries, raises a local
 * macOS notification when a session needs its owner or fails, and, with a
 * configured CLI profile, reports the change to Tedix through a detached
 * `tedix work agent-session-report` call. It never prints to stdout, prompts, or blocks the host turn.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { OfficeObservationSchema } from "@tedix/api-contract/schemas/office-activity";
import { isHostSessionId } from "@tedix/api-contract/utils/host-session-id";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, normalize } from "node:path";
import {
	reportsSessions,
	sessionReportingProjects,
} from "../session-reporting";
import {
	type AgentContextOptions,
	resolveAgentContext,
} from "../agent-context";
import {
	AGENT_IDENTITY_ENV,
	CLI_VERSION,
	looksLikeUuid,
	selfCommand,
} from "../shared";
import {
	captureOwnsStop,
	codexSideThread,
	isObject,
	isoSeconds,
	type JsonObject,
	PROFILE,
	unattendedRun,
} from "./hook-io";

const SESSION_KEY = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;
const ORGANIZATION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const STATES = new Set(["working", "needs_you", "done", "error", "ended"]);
const HARNESSES = new Set([
	"claude-code",
	"codex",
	"cursor",
	"antigravity",
	"devin",
	"opencode",
]);
const TRUTHY = new Set(["1", "true", "yes"]);
const FALSY = new Set(["0", "false", "no"]);
const SUMMARY_LIMIT = 160;
const LABEL_LIMIT = 120;
export const STATUS_EVENT_LIMIT = 8 * 1024 * 1024;
const LOG_LIMIT = 1024 * 1024;
/** Tail of a Claude Code transcript searched for its latest `/rename` title. */
export const TRANSCRIPT_TAIL = 512 * 1024;
/** Tail of the Codex session index searched for a thread name. */
const CODEX_INDEX_TAIL = 1024 * 1024;
const QUESTION =
	/should i|do you want|would you like|want me to|which option|please (?:confirm|approve|choose)|let me know|need your|waiting for you/i;
const SUBTITLES: Record<string, string> = {
	needs_you: "Needs you",
	error: "Error",
};
const RULE = /^[-*_=|: ]+$/;

/**
 * Seam for a future session supervisor: when it auto-continues a Stop, it
 * writes `<harness>-<session>` + this suffix into the status directory before
 * the host's Stop hooks run. The reporter consumes the marker and records the
 * session as still working instead of waiting on its owner.
 */
export const SUPERVISOR_CONTINUED_SUFFIX = ".supervisor-continued";

/**
 * Written when a Tedix auto reply continues a session (`recordAutoContinued`).
 * The Stop that ends the continued turn consumes it and is classified even
 * though the host reports `stop_hook_active` (Codex does after a Stop hook
 * continues the turn), so the session does not stay `working`.
 */
export const AUTO_CONTINUED_SUFFIX = ".auto-continued";

/** A session without a status update for this long has ended without saying so. */
export const STATUS_ENDED_AFTER_MS = 12 * 60 * 60 * 1000;
/** Unchanged tool activity reports at most this often per session. */
export const STATUS_HEARTBEAT_MS = 2 * 60_000;
/** Session files untouched this long are removed. */
export const STATUS_PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** True when the session reported `ended` or has not reported for 12 hours. */
export function statusEnded(
	record: JsonObject | undefined,
	now: number,
): boolean {
	if (!record) return true;
	if (record.state === "ended") return true;
	const at =
		typeof record.updatedAt === "string" ? Date.parse(record.updatedAt) : NaN;
	return Number.isNaN(at) || now - at > STATUS_ENDED_AFTER_MS;
}

/**
 * Remove per-session status files and markers untouched for 7 days, so
 * sessions that ended without a final status do not accumulate. Best effort;
 * returns the number removed.
 */
export function pruneStatusFiles(env: NodeJS.ProcessEnv, now: number): number {
	const directory = statusDir(env);
	let removed = 0;
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch {
		return 0;
	}
	for (const name of names) {
		if (!/^(claude-code|codex|cursor|antigravity|devin|opencode)-/.test(name))
			continue;
		const path = join(directory, name);
		try {
			if (now - statSync(path).mtimeMs <= STATUS_PRUNE_AFTER_MS) continue;
			rmSync(path, { force: true });
			removed += 1;
		} catch {
			// Removed concurrently or unreadable: skip.
		}
	}
	return removed;
}

/** Options for detached children: a new process group with no stdin. */
export const DETACHED = { detached: true, stdin: "ignore" } as const;

/** Detached options; `env` replaces the host environment for that child. */
export type DetachedOptions = typeof DETACHED & { env?: NodeJS.ProcessEnv };

export interface StatusDeps {
	env: NodeJS.ProcessEnv;
	stdin: string;
	cwd: string;
	platform?: NodeJS.Platform;
	/** Resolve an executable on PATH, or undefined. */
	which?: (name: string) => string | undefined;
	/** Start a detached child; `tedix` means this CLI. */
	spawn?: (args: string[], options: DetachedOptions) => void;
	label?: (cwd: unknown) => string;
	/** The session's local project and Work item binding; empty when unbound. */
	binding?: (
		cwd: string,
		sessionId: string,
		env: NodeJS.ProcessEnv,
	) => SessionBinding;
	/** The name the owner gave the session in its host, or undefined. */
	sessionName?: (
		event: JsonObject,
		harness: string,
		env: NodeJS.ProcessEnv,
	) => string | undefined;
	now?: () => Date;
	/**
	 * True when `tedix hooks capture-stop` owns this chat's Stop status, so this
	 * hook leaves it alone. Defaults to the local decision-capture opt-in check.
	 */
	captureOwnsStop?: (stdin: string, env: NodeJS.ProcessEnv) => boolean;
}

type Outcome = [state: string, summary: string];

/** Project and current Work item of a session, from the local binding. */
export interface SessionBinding {
	projectId?: string;
	workItemId?: string;
}

/** Server urgency triage of one agent turn (`work.triage_agent_turn`). */
export interface TriageResult {
	status: "ok" | "unavailable";
	urgency: "now" | "later";
	attentionKind?: "needs_you" | "fyi";
	labels: Record<string, number>;
	urgentLabels: string[];
	model: string;
	policyVersion: number;
	latencyMs: number;
}

function baseDir(env: NodeJS.ProcessEnv): string {
	return env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
}

export function statusDir(env: NodeJS.ProcessEnv): string {
	return join(baseDir(env), "agent-status");
}

/** The log's path, after moving a full log aside. One older log is kept. */
function rotatedLog(directory: string): string {
	const path = join(directory, "report.log");
	if (existsSync(path) && statSync(path).size > LOG_LIMIT)
		renameSync(path, join(directory, "report.log.1"));
	return path;
}

export function statusLog(env: NodeJS.ProcessEnv, message: string): void {
	try {
		const directory = statusDir(env);
		if (!existsSync(directory)) return;
		appendFileSync(
			rotatedLog(directory),
			`${isoSeconds(new Date(), true)} ${message}\n`,
		);
	} catch {
		// Logging is best effort.
	}
}

function loadConfig(env: NodeJS.ProcessEnv): JsonObject {
	try {
		const value: unknown = JSON.parse(
			readFileSync(join(baseDir(env), "agent-status.json"), "utf8"),
		);
		return isObject(value) ? value : {};
	} catch {
		return {};
	}
}

/** Profile, organization and notify when the owner opted in, else undefined. */
export function statusSettings(
	env: NodeJS.ProcessEnv,
	context?: Pick<AgentContextOptions, "cwd" | "sessionId"> & {
		/** The coding tool the session runs in, when the caller knows it. */
		harness?: string;
	},
): { profile?: string; organization?: string; notify: boolean } | undefined {
	const config = loadConfig(env);
	const toggle = (env.TEDIX_AGENT_STATUS ?? "").trim().toLowerCase();
	if (FALSY.has(toggle)) return undefined;
	if (config.sessionReporting !== undefined) {
		if (!context) return undefined;
		const { harness, ...where } = context;
		const options = {
			...where,
			env,
			configDir: baseDir(env),
			allowDefault: true,
		};
		const binding = resolveAgentContext(options);
		if (
			binding.status !== "bound" ||
			!binding.workspace ||
			!binding.org ||
			!binding.mcpUrl
		)
			return undefined;
		const projects = sessionReportingProjects(
			{
				workspace: binding.workspace,
				org: binding.org,
				mcpUrl: binding.mcpUrl,
			},
			options,
		);
		if (projects) {
			if (
				binding.decisionCapture !== true ||
				!reportsSessions(projects, binding.projectId, harness)
			)
				return undefined;
			return {
				profile: binding.workspace,
				organization: binding.org,
				notify: config.notify !== false,
			};
		}
	}
	if (!TRUTHY.has(toggle) && config.enabled !== true) {
		if (!context || config.enabled === false) return undefined;
		const binding = resolveAgentContext({
			...context,
			env,
			configDir: baseDir(env),
			allowDefault: true,
		});
		if (
			binding.status !== "bound" ||
			binding.decisionCapture !== true ||
			!binding.workspace ||
			!PROFILE.test(binding.workspace) ||
			!binding.org ||
			!ORGANIZATION.test(binding.org)
		)
			return undefined;
		return {
			profile: binding.workspace,
			organization: binding.org,
			notify: false,
		};
	}
	const profile = env.TEDIX_AGENT_STATUS_PROFILE || config.profile;
	// A Connect profile spans organizations; without one it reports to its default.
	const organization =
		env.TEDIX_AGENT_STATUS_ORGANIZATION || config.organization;
	return {
		...(typeof profile === "string" && PROFILE.test(profile)
			? { profile }
			: {}),
		...(typeof organization === "string" && ORGANIZATION.test(organization)
			? { organization }
			: {}),
		notify: config.notify !== false,
	};
}

export function oneLine(value: unknown, limit: number): string {
	const text = String(value)
		.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

function stripMarkdown(line: string): string {
	return line
		.replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, "")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/(\*\*|__|\*|_|`+|~~)/g, "")
		.trim();
}

function paragraphs(message: string): string[] {
	const withoutCode = message.replace(
		/```.*?(?:```|$)|~~~.*?(?:~~~|$)/gs,
		"\n\n",
	);
	const blocks: string[] = [];
	for (const block of withoutCode.split(/\n\s*\n/)) {
		const text = block
			.split(/\r\n|\r|\n/)
			.map(stripMarkdown)
			.filter((line) => line && !RULE.test(line))
			.join(" ")
			.trim();
		if (text) blocks.push(text);
	}
	return blocks;
}

function firstMeaningfulLine(message: string): string {
	let inFence = false;
	for (const raw of message.split(/\r\n|\r|\n/)) {
		const stripped = raw.trim();
		if (stripped.startsWith("```") || stripped.startsWith("~~~")) {
			inFence = !inFence;
			continue;
		}
		if (inFence || !stripped || stripped.startsWith("#") || RULE.test(stripped))
			continue;
		const line = stripMarkdown(stripped);
		if (line) return line;
	}
	return "";
}

function doneSummary(message: string, last: string): string {
	return oneLine(
		firstMeaningfulLine(message) || last || "Turn complete",
		SUMMARY_LIMIT,
	);
}

export function classifyStop(message: unknown): Outcome {
	if (typeof message !== "string" || !message.trim())
		return ["done", "Turn complete"];
	const blocks = paragraphs(message);
	const last = blocks.at(-1) ?? "";
	if (last && (last.trimEnd().endsWith("?") || QUESTION.test(last)))
		return ["needs_you", oneLine(last, SUMMARY_LIMIT)];
	return ["done", doneSummary(message, last)];
}

/** Notification prefixes for urgent triage labels, most specific first. */
const URGENT: Array<[RegExp, string]> = [
	[/block|fail|error|stuck|broken/i, "Blocker"],
	[
		/login|consent|auth|mfa|credential|approv|permission|secret|access/i,
		"Needs you (login/consent)",
	],
	[
		/risk|deploy|delete|destruct|irreversib|prod|release|spend|payment/i,
		"Risky (deploy/delete)",
	],
];

/**
 * Map a Stop to [state, summary]. Failed triage never asks the human to act.
 */
export function triagedOutcome(
	message: unknown,
	triage: TriageResult | undefined,
): Outcome {
	if (typeof message !== "string" || !message.trim())
		return classifyStop(message);
	if (triage?.status === "unavailable")
		return ["done", "Turn ended; triage unavailable"];
	if (!triage) return classifyStop(message);
	const blocks = paragraphs(message);
	const last = blocks.at(-1) ?? "";
	if (triage.urgency !== "now") return ["done", doneSummary(message, last)];
	const line = firstMeaningfulLine(message) || last || "Agent turn ended";
	const prefix =
		URGENT.find(([pattern]) =>
			triage.urgentLabels.some((label) => pattern.test(label)),
		)?.[1] ?? "Needs you";
	const [state, summary] = classifyStop(message);
	return [
		"needs_you",
		oneLine(
			`${prefix}: ${prefix === "Needs you" && state === "needs_you" ? summary : line}`,
			SUMMARY_LIMIT,
		),
	];
}

function sortedJson(value: unknown): string {
	const sort = (item: unknown): unknown =>
		Array.isArray(item)
			? item.map(sort)
			: isObject(item)
				? Object.fromEntries(
						Object.keys(item)
							.sort()
							.map((key) => [key, sort(item[key])]),
					)
				: item;
	return JSON.stringify(sort(value)) ?? "";
}

function permissionSummary(event: JsonObject, env: NodeJS.ProcessEnv): string {
	const harness = harnessOf(event, env);
	const name =
		{
			opencode: "An OpenCode",
			cursor: "A Cursor",
			antigravity: "An Antigravity",
			codex: "A Codex",
			devin: "A Devin",
		}[harness] ?? "A Claude Code";
	const tool = String(event.tool_name ?? "").toLowerCase();
	const action = /external_directory/.test(tool)
		? "read files outside its project"
		: /bash|shell|terminal/.test(tool)
			? "run a shell command"
			: /edit|write|patch/.test(tool)
				? "change project files"
				: /read|glob|grep|search/.test(tool)
					? "read project files"
					: /web|fetch|browse/.test(tool)
						? "access a website"
						: "use a tool";
	return `${name} session wants to ${action}.`;
}

function textOf(value: unknown): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "string") return value;
	if (isObject(value))
		for (const key of ["message", "type", "error"])
			if (typeof value[key] === "string") return value[key];
	return sortedJson(value).slice(0, 200);
}

/**
 * Map a host event to [state, summary]; undefined means the event is ignored.
 * `supervisorContinued` marks a Stop the supervisor auto-continued: the session
 * keeps working and is never reported as waiting on its owner.
 */
export function transition(
	event: JsonObject,
	{ supervisorContinued = false }: { supervisorContinued?: boolean } = {},
	env: NodeJS.ProcessEnv = {},
): Outcome | undefined {
	const name = event.hook_event_name;
	if (name === "UserPromptSubmit" || name === "PostToolUse")
		return ["working", "Working"];
	if (name === "PermissionRequest") {
		return ["needs_you", permissionSummary(event, env)];
	}
	if (name === "Notification") {
		if (
			["permission_prompt", "elicitation_dialog"].includes(
				event.notification_type,
			)
		)
			return [
				"needs_you",
				oneLine(event.message || "Waiting for your input", SUMMARY_LIMIT),
			];
		return undefined;
	}
	if (name === "StopFailure") {
		const error = textOf(event.error) || "Turn failed";
		const details = textOf(event.error_details || event.details);
		return [
			"error",
			oneLine(details ? `${error}: ${details}` : error, SUMMARY_LIMIT),
		];
	}
	if (name === "Stop") {
		if (event.stop_hook_active) return undefined;
		if (supervisorContinued) return ["working", "Continued by supervisor"];
		return classifyStop(event.last_assistant_message);
	}
	if (name === "SessionEnd")
		return [
			"ended",
			oneLine(
				typeof event.reason === "string"
					? `Session ended (${event.reason})`
					: "Session ended",
				SUMMARY_LIMIT,
			),
		];
	return undefined;
}

export function harnessOf(event: JsonObject, env: NodeJS.ProcessEnv): string {
	if (env.TEDIX_HOOK_HOST === "devin" || env.DEVIN_PROJECT_DIR) return "devin";
	if (env.TEDIX_HOOK_HOST === "opencode") return "opencode";
	if (env.TEDIX_HOOK_HOST === "antigravity") return "antigravity";
	if (env.TEDIX_HOOK_HOST === "cursor") return "cursor";
	if (
		(event.turn_id !== undefined && event.turn_id !== null) ||
		env.CODEX_THREAD_ID ||
		env.CODEX_SESSION_ID
	)
		return "codex";
	// Codex SessionEnd carries no turn_id. Its transcript is a `rollout-*.jsonl`
	// file, or null for a side thread Codex never saves; Claude Code always
	// names a `<session>.jsonl` transcript.
	const transcript = event.transcript_path;
	return transcript === null ||
		(typeof transcript === "string" &&
			/^rollout-.*\.jsonl$/.test(basename(transcript)))
		? "codex"
		: "claude-code";
}

function labelFor(cwd: unknown, fallback: string): string {
	const directory = typeof cwd === "string" && cwd ? cwd : fallback;
	let folder = basename(normalize(directory)) || directory;
	try {
		const lines = execFileSync(
			"git",
			["-C", directory, "rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000 },
		)
			.split(/\r?\n/)
			.filter(Boolean);
		if (lines.length === 2) {
			folder = basename(lines[0]!) || folder;
			return oneLine(`${folder} · ${lines[1]}`, LABEL_LIMIT);
		}
	} catch {
		// Outside a repository: the folder name is the label.
	}
	return oneLine(folder, LABEL_LIMIT);
}

/** The session's bound project and Work item; empty when unbound or unreadable. */
export function sessionBinding(
	cwd: string,
	sessionId: string,
	env: NodeJS.ProcessEnv,
): SessionBinding {
	if (!isHostSessionId(sessionId)) return {};
	try {
		const context = resolveAgentContext({
			cwd,
			sessionId,
			env,
			configDir: baseDir(env),
			allowDefault: true,
		});
		if (context.status !== "bound") return {};
		return { projectId: context.projectId, workItemId: context.workItemId };
	} catch {
		return {};
	}
}

/** Lines of the last `limit` bytes of a file, newest first; [] when unreadable. */
export function tailLines(path: string, limit: number): string[] {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const size = fstatSync(fd).size;
		const length = Math.min(size, limit);
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		return buffer.toString("utf8").split(/\r?\n/).reverse();
	} catch {
		return [];
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function lastJson(
	lines: string[],
	marker: string,
	pick: (row: JsonObject) => unknown,
): string | undefined {
	for (const line of lines) {
		if (!line.includes(marker)) continue;
		try {
			const row: unknown = JSON.parse(line);
			const value = isObject(row) ? pick(row) : undefined;
			if (typeof value === "string" && value.trim()) return value;
		} catch {
			// A partial first line of the tail or a malformed row.
		}
	}
	return undefined;
}

/**
 * An explicit lane label, the host's saved name, or the prompt's first heading.
 */
export function sessionName(
	event: JsonObject,
	harness: string,
	env: NodeJS.ProcessEnv,
): string | undefined {
	if (env.TEDIX_LANE_LABEL?.trim()) return env.TEDIX_LANE_LABEL.trim();
	const heading =
		typeof event.prompt === "string"
			? /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(event.prompt)?.[1]
			: undefined;
	if (harness === "codex") {
		const index = join(
			env.CODEX_HOME || join(homedir(), ".codex"),
			"session_index.jsonl",
		);
		return (
			lastJson(tailLines(index, CODEX_INDEX_TAIL), event.session_id, (row) =>
				row.id === event.session_id ? row.thread_name : undefined,
			) ?? heading
		);
	}
	if (typeof event.transcript_path !== "string" || !event.transcript_path)
		return heading;
	return (
		lastJson(
			tailLines(event.transcript_path, TRANSCRIPT_TAIL),
			"custom-title",
			(row) => (row.type === "custom-title" ? row.customTitle : undefined),
		) ?? heading
	);
}

function readState(path: string): JsonObject | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return isObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function writeState(path: string, record: JsonObject): void {
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
	renameSync(temporary, path);
}

/** Atomically consume a marker file; true when it existed. */
function consume(path: string): boolean {
	try {
		rmSync(path);
		return true;
	} catch {
		return false;
	}
}

/** A JSON literal that is pure ASCII, safe inside generated source. */
export function asciiJson(value: unknown): string {
	return JSON.stringify(value).replace(
		/[\u007f-￿]/g,
		(character) =>
			`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function uuidField(key: string, value: unknown): Record<string, string> {
	return typeof value === "string" && looksLikeUuid(value)
		? { [key]: value }
		: {};
}

/** The `--input` JSON for one report; throws on an invalid payload. */
export function reportInput(payload: JsonObject): string {
	if (
		!HARNESSES.has(payload.harness) ||
		!STATES.has(payload.state) ||
		!SESSION_KEY.test(String(payload.sessionKey ?? ""))
	)
		throw new Error("invalid report payload");
	const fields = {
		harness: payload.harness,
		sessionKey: payload.sessionKey,
		state: payload.state,
		summary: oneLine(payload.summary || "", SUMMARY_LIMIT),
		label: oneLine(payload.label || "", LABEL_LIMIT),
		...(typeof payload.replacesSessionKey === "string" &&
		SESSION_KEY.test(payload.replacesSessionKey)
			? { replacesSessionKey: payload.replacesSessionKey }
			: {}),
		...uuidField("projectId", payload.projectId),
		...uuidField("workItemId", payload.workItemId),
		...(payload.telemetry ? { telemetry: payload.telemetry } : {}),
		...(payload.observation
			? { observation: OfficeObservationSchema.parse(payload.observation) }
			: {}),
	};
	return asciiJson(fields);
}

function detachedSpawner(env: NodeJS.ProcessEnv) {
	return (args: string[], options: DetachedOptions): void => {
		const [command, prefix] =
			args[0] === "tedix" ? selfCommand() : [args[0]!, [] as string[]];
		// Only what went wrong is kept: these commands print the whole session
		// they reported, which had grown this log to hundreds of megabytes.
		const output = openSync(rotatedLog(statusDir(env)), "a");
		try {
			spawn(command, [...prefix, ...args.slice(1)], {
				env: { ...(options.env ?? env) },
				detached: options.detached,
				stdio: [options.stdin, "ignore", output],
			}).unref();
		} finally {
			closeSync(output);
		}
	};
}

function supervisorMarker(
	directory: string,
	harness: string,
	sessionKey: string,
): string {
	return join(
		directory,
		`${harness}-${sessionKey}${SUPERVISOR_CONTINUED_SUFFIX}`,
	);
}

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

/**
 * The Stop status for a chat whose decision capture owns Stop: the same local
 * state, notification and report as `runAgentStatus`. Unavailable triage ends
 * the turn without reporting that the human needs to act.
 */
export async function applyTriagedStop(
	deps: StatusDeps,
	event: JsonObject,
	triage: TriageResult | undefined,
): Promise<void> {
	const sessionKey = event.session_id;
	if (typeof sessionKey !== "string" || !SESSION_KEY.test(sessionKey)) return;
	const configured = statusSettings(deps.env, {
		cwd: typeof event.cwd === "string" ? event.cwd : deps.cwd,
		sessionId: sessionKey,
		harness: harnessOf(event, deps.env),
	});
	if (!configured) return;
	const harness = harnessOf(event, deps.env);
	const supervisorContinued = consume(
		supervisorMarker(statusDir(deps.env), harness, sessionKey),
	);
	const autoContinued = consume(
		join(
			statusDir(deps.env),
			`${harness}-${sessionKey}${AUTO_CONTINUED_SUFFIX}`,
		),
	);
	if (event.stop_hook_active && !autoContinued) return;
	const outcome: Outcome = supervisorContinued
		? ["working", "Continued by supervisor"]
		: triagedOutcome(event.last_assistant_message, triage);
	recordStatus(
		deps,
		configured,
		{ ...event, hook_event_name: "Stop" },
		harness,
		sessionKey,
		outcome,
	);
}

/**
 * Record the session as working now because a Tedix auto reply continued it
 * after its Stop was already recorded. Unlike the supervisor marker, which the
 * next Stop consumes, this leaves the next Stop to be classified normally, so
 * an urgent turn after an auto reply still notifies. `working` never notifies.
 */
export function recordAutoContinued(deps: StatusDeps, event: JsonObject): void {
	const sessionKey = event.session_id;
	if (typeof sessionKey !== "string" || !SESSION_KEY.test(sessionKey)) return;
	const configured = statusSettings(deps.env, {
		cwd: typeof event.cwd === "string" ? event.cwd : deps.cwd,
		sessionId: sessionKey,
		harness: harnessOf(event, deps.env),
	});
	if (!configured) return;
	const harness = harnessOf(event, deps.env);
	recordStatus(
		deps,
		configured,
		{ ...event, hook_event_name: "Stop" },
		harness,
		sessionKey,
		["working", "Continued by Tedix auto reply"],
	);
	writeFileSync(
		join(
			statusDir(deps.env),
			`${harness}-${sessionKey}${AUTO_CONTINUED_SUFFIX}`,
		),
		"",
		{ mode: 0o600 },
	);
}

function recordStatus(
	deps: StatusDeps,
	configured: NonNullable<ReturnType<typeof statusSettings>>,
	event: JsonObject,
	harness: string,
	sessionKey: string,
	[state, summary]: Outcome,
): void {
	// Codex side threads (prompt suggestions, memory consolidation) are not
	// sessions the owner started.
	if (harness === "codex" && codexSideThread(event)) return;
	const { env } = deps;
	const unattended =
		Boolean(env.TEDIX_LANE_ID || env.TEDIX_LANE_LOG) ||
		env.CLAUDE_CODE_SESSION_ATTENDED === "0" ||
		unattendedRun(event, env);
	// Tedix runs OpenCode lanes with `opencode run --auto`, which answers its own
	// permission asks; the session keeps working rather than failing.
	if (
		harness === "opencode" &&
		Boolean(env.TEDIX_LANE_ID || env.TEDIX_LANE_LOG) &&
		event.hook_event_name === "PermissionRequest"
	)
		[state, summary] = [
			"working",
			`${summary.replace(/\.$/, "")}; the lane approves it automatically.`,
		];
	else if (unattended && state === "needs_you") state = "error";
	const directory = statusDir(env);
	const path = join(directory, `${harness}-${sessionKey}.json`);
	const previous = readState(path);
	pruneStatusFiles(env, (deps.now ?? (() => new Date()))().getTime());
	const previousState = previous?.state;
	const cwd = typeof event.cwd === "string" && event.cwd ? event.cwd : deps.cwd;
	let bound: SessionBinding = {};
	let name: string | undefined;
	try {
		bound = (deps.binding ?? sessionBinding)(cwd, sessionKey, env);
	} catch {
		// The binding is best effort.
	}
	try {
		name = (deps.sessionName ?? sessionName)(event, harness, env);
	} catch {
		// The name is best effort.
	}
	name = env.TEDIX_LANE_LABEL?.trim() || name || previous?.sessionName;
	const workItemId = looksLikeUuid(env.TEDIX_WORK_ID ?? "")
		? env.TEDIX_WORK_ID
		: bound.workItemId;
	const claimedSession = env.TEDIX_AGENT_SESSION;
	const reportSession =
		claimedSession?.startsWith(`${harness}:`) &&
		SESSION_KEY.test(claimedSession)
			? claimedSession
			: env.TEDIX_LANE_ID || sessionKey;
	const label = name
		? oneLine(name, LABEL_LIMIT)
		: workItemId
			? ""
			: (deps.label ?? ((value) => labelFor(value, deps.cwd)))(event.cwd);
	const binding = {
		...uuidField("projectId", bound.projectId),
		...uuidField("workItemId", workItemId),
	};
	const changed =
		!previous ||
		previousState !== state ||
		(["done", "needs_you"].includes(state) && previous.summary !== summary) ||
		previous.label !== label ||
		previous.reportSession !== reportSession ||
		previous.projectId !== binding.projectId ||
		previous.workItemId !== binding.workItemId;
	const now = (deps.now ?? (() => new Date()))();
	// Tool activity renews liveness even when the state and label do not change,
	// well inside the board's default five-minute inactivity window.
	if (
		!changed &&
		now.getTime() - Date.parse(previous.updatedAt) < STATUS_HEARTBEAT_MS
	) {
		writeState(path, {
			...previous,
			coalescedCount: Math.min(
				999_999,
				Number(previous.coalescedCount ?? 0) + 1,
			),
		});
		return;
	}
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	chmodSync(directory, 0o700);
	const record = {
		harness,
		sessionKey,
		state,
		summary,
		label,
		sessionName: name,
		reportSession,
		...binding,
		cwd: typeof event.cwd === "string" ? event.cwd : "",
		updatedAt: isoSeconds(now, true),
	};
	if (state === "ended") rmSync(path, { force: true });
	else writeState(path, record);
	const start = deps.spawn ?? detachedSpawner(env);
	const platform = deps.platform ?? process.platform;
	const which = deps.which ?? ((name: string) => Bun.which(name) ?? undefined);
	if (
		configured.notify &&
		!unattended &&
		SUBTITLES[state] &&
		previousState !== state
	) {
		try {
			let url: string | undefined;
			const origin = env.TEDIX_OS_URL || loadConfig(env).osUrl;
			if (typeof origin === "string") {
				try {
					const parsed = new URL(origin);
					if (
						parsed.protocol === "https:" &&
						!parsed.username &&
						!parsed.password
					)
						url = new URL(
							binding.workItemId
								? `/work/items/${binding.workItemId}`
								: "/work",
							parsed.origin,
						).href;
				} catch {
					/* An invalid optional URL leaves the notification without an action. */
				}
			}
			if (platform === "darwin" && which("terminal-notifier"))
				start(
					[
						"terminal-notifier",
						"-message",
						/[{}\[\]]/.test(summary)
							? state === "needs_you"
								? "An agent session is waiting for your input."
								: "An agent session encountered an error."
							: summary || SUBTITLES[state]!,
						"-title",
						oneLine(`Tedix · ${label}`, LABEL_LIMIT + 10),
						...(url ? ["-open", url] : []),
						"-subtitle",
						SUBTITLES[state]!,
					],
					DETACHED,
				);
		} catch (error) {
			statusLog(env, `notify failed: ${(error as Error).name}`);
		}
	}
	if (configured.profile) {
		const observation = OfficeObservationSchema.safeParse({
			id: randomUUID(),
			at: now.toISOString(),
			source: "hook",
			host: harness,
			sessionKey: reportSession,
			trigger: event.hook_event_name,
			outcome: "observed",
			reason: "reported",
			reportedState: state,
			reporterVersion: CLI_VERSION,
			occurrences: Math.min(
				1_000_000,
				Number(previous?.coalescedCount ?? 0) + 1,
			),
		});
		// The session board accepts only the signed-in user, so the report uses the
		// stored login, never an exported agent identity.
		const userEnv = { ...env };
		for (const key of AGENT_IDENTITY_ENV) delete userEnv[key];
		start(
			[
				"tedix",
				"-w",
				configured.profile,
				...(configured.organization
					? ["--organization", configured.organization]
					: []),
				"lane",
				"report",
				"--input",
				reportInput({
					...record,
					...(observation.success ? { observation: observation.data } : {}),
					sessionKey: reportSession,
					...(reportSession !== sessionKey
						? { replacesSessionKey: sessionKey }
						: {}),
				}),
				...(typeof event.transcript_path === "string"
					? ["--lane-transcript", event.transcript_path]
					: []),
			],
			{ ...DETACHED, env: userEnv },
		);
	}
}
