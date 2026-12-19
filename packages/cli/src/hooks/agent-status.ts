/**
 * Opt-in turn-status reporter for local Claude Code and Codex sessions.
 *
 * Records one line of state per session at turn boundaries, raises a local
 * macOS notification when a session needs its owner or fails, and, with a
 * configured CLI profile, reports the change to Tedix through a detached
 * `tedix work agent-session-report` call. It never prints to stdout, prompts, or blocks the host turn.
 */
import { randomUUID } from "node:crypto";
import { OfficeObservationSchema } from "@tedix/api-contract/schemas/office-activity";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_IDENTITY_ENV, CLI_VERSION, looksLikeUuid } from "../shared";
import {
	loadConfig,
	pruneStatusFiles,
	statusDir,
	statusLog,
	statusSettings,
} from "./agent-status-files";
import {
	DETACHED,
	type DetachedOptions,
	notifyStatus,
	SUBTITLES,
	detachedSpawner,
	reportInput,
	SESSION_KEY,
	uuidField,
} from "./agent-status-report";
import {
	consume,
	harnessOf,
	LABEL_LIMIT,
	labelFor,
	readState,
	type SessionBinding,
	sessionBinding,
	sessionName,
	transition,
	writeState,
} from "./agent-status-session";
import {
	oneLine,
	type Outcome,
	SUMMARY_LIMIT,
	type TriageResult,
	triagedOutcome,
} from "./agent-status-text";
import {
	captureOwnsStop,
	codexSideThread,
	isoSeconds,
	unattendedRun,
} from "./hook-io";
import { isObject, type JsonObject } from "./hook-json";

export const STATUS_EVENT_LIMIT = 8 * 1024 * 1024;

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

/** Unchanged tool activity reports at most this often per session. */
export const STATUS_HEARTBEAT_MS = 2 * 60_000;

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
	// A Tedix OpenCode lane answers permission asks over ACP itself; the session
	// keeps working rather than failing.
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
		notifyStatus(
			{ env, start, platform, which },
			{ state, summary, label, workItemId: binding.workItemId },
		);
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
