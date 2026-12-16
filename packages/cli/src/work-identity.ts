import { ConfiguredLocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import {
	WorkExecutorSchema,
	localWorkExecutorReference,
	workExecutorReference,
} from "@tedix/api-contract/schemas/work-execution";
import { type WorkExecutorReference } from "@tedix/api-contract/schemas/work-attempts";
import {
	externalAgentProfileSlot,
	ownHarnessSessionKey,
	readExternalAgentProfile,
	storedSessionByKey,
} from "./external-agent-profile-slots";
import { nearestHostHarness } from "./host-ancestry";
import type { WorkAttemptKey } from "./work-attempt-store";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkContext } from "./work";

// Any non-zero exit signals "the board operation did not succeed" — matching the
// CLI's failed/canceled → 2 convention so automation can branch on it.
export const WORK_EXIT_FAIL = 2;

export const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BoardError {
	reason?: string;
	/** Server-provided retry delay, in seconds. */
	retryAfter?: number;
	data?: Record<string, unknown>;
	code?: string;
	status?: number;
	message: string;
}

export interface BoardResult {
	value: unknown;
	error?: BoardError;
}

/** Parse --expected-work-item-version before anything is sent to the board. */
export function parseExpectedWorkItemVersion(
	value: string | undefined,
): number | undefined {
	if (value === undefined) return undefined;
	const text = value.trim();
	const version = Number(text);
	if (!/^\d+$/.test(text) || !Number.isSafeInteger(version) || version < 1)
		throw new Error("--expected-work-item-version must be a positive integer");
	return version;
}

/** Parse a flag value against an enum schema, failing with one plain line. */
export function parseFlagChoice<T extends string>(
	flag: string,
	schema: {
		options: readonly T[];
		safeParse(value: unknown): { success: true; data: T } | { success: false };
	},
	value: unknown,
): T {
	const parsed = schema.safeParse(value);
	if (parsed.success) return parsed.data;
	throw new Error(
		`${flag} must be one of ${schema.options.join("|")}, got "${String(value)}"`,
	);
}

export function isUuid(value: string): boolean {
	return UUID_RE.test(value.trim());
}

/** Aggregate native catalog namespaces sanitize slug → `[^a-zA-Z0-9_]` = `_`. */
export function tediNamespace(slug: string): string {
	return slug.trim().replace(/[^a-zA-Z0-9_]/g, "_");
}

export function identityBoundCallable(
	as: string | undefined,
	nativeCallable: string,
	tediTool: string,
): string {
	if (!as) return nativeCallable;
	if (isUuid(as)) {
		throw new Error("--as requires a hydrated tedi slug, not a UUID");
	}
	return `${tediNamespace(as)}.${tediTool}`;
}

export function mutationCallable(
	as: string | undefined,
	nativeCallable: string,
): string {
	if (as?.trim()) {
		throw new Error(
			"--as selects a read-only tedi namespace and cannot authorize work mutations; authenticate as that tedi or use an explicit delegated credential",
		);
	}
	return nativeCallable;
}

export function workAttemptKey(
	ctx: WorkContext,
	workItemId: string,
	serverAgentSession?: string,
): WorkAttemptKey {
	assertUnambiguousSession(resolveAgentSession(ctx.work.session));
	const agentSession =
		serverAgentSession?.trim() ||
		resolveAgentSession(ctx.work.session)?.session;
	return {
		workspace: ctx.workspace,
		actor: ctx.work.as?.trim() || "credential",
		agentSession: agentSession ?? "unidentified-session",
		workItemId,
	};
}

export function cachedAttemptId(
	ctx: WorkContext,
	workItemId: string,
): string | null {
	return ctx.attemptStore.get(workAttemptKey(ctx, workItemId));
}

export function missingAttemptResult(workItemId: string): BoardResult {
	return {
		value: undefined,
		error: {
			code: "ATTEMPT_NOT_CACHED",
			message: `No attempt id is cached for ${workItemId}. Start an attempt in this workspace before heartbeating, settling, or submitting evidence.`,
		},
	};
}

function envTrim(name: string): string | undefined {
	const v = process.env[name];
	return v?.trim() ? v.trim() : undefined;
}

interface AgentSession {
	/** `<harness>:<id>` — the traceable session key stored on board writes. */
	session: string;
	/** Harness family: claude-code, codex, cursor, or cli. */
	harness: string;
	/** True when the id is a best-effort shell fallback, not a durable session id. */
	derived: boolean;
	ambiguousNative?: string[];
}

const KNOWN_AGENT_HARNESSES = new Set([
	"claude-code",
	"codex",
	"devin",
	"cursor",
	"opencode",
	"tedi",
	"cli",
]);

/** Shape-only pre-push boundary; the server certifies the opaque exact value. */
export const GATE_SESSION_KEY =
	/^(?=.{3,300}$)[a-z0-9-]+:[^\t\r\n:][^\t\r\n]*$/i;

function harnessFromSessionPrefix(session: string): string | undefined {
	const separator = session.indexOf(":");
	if (separator <= 0) return undefined;
	const prefix = session.slice(0, separator);
	return KNOWN_AGENT_HARNESSES.has(prefix) ||
		ConfiguredLocalExecutorSchema.safeParse(prefix).success
		? prefix
		: undefined;
}

/**
 * Resolve the calling agent SESSION identity so every board write traces to one
 * of the parallel harness runs, not merely to a role+model. This is the fix for
 * the session-identity blind spot: the board previously captured *who* (tedi
 * role) and the commit captured *what model*, but not *which of the ~10 live
 * Codex/Claude sessions* did the work. Resolution order:
 *   1. `--session <id>`            explicit flag (wins)
 *   2. `TEDIX_AGENT_SESSION`       documented per-session env override (any harness)
 *   3. harness-native session env  CLAUDE_CODE_SESSION_ID / CODEX_* / CURSOR_*
 *   4. best-effort shell fallback  harness=cli, id from PPID — flagged `derived`
 *      so a consumer never mistakes an auto-grouped shell id for a durable one.
 * A key an older CLI bound to another harness's principal resolves to its
 * successor key (`ownHarnessSessionKey`), so a session never acts as that
 * principal.
 */
export function resolveAgentSession(
	explicit?: string,
): AgentSession | undefined {
	const session = detectAgentSession(explicit);
	if (!session || session.derived) return session;
	let key = session.session;
	try {
		key = ownHarnessSessionKey(key);
	} catch {
		// Unreadable store: the external-agent paths that read it report it.
	}
	return key === session.session ? session : { ...session, session: key };
}

function detectAgentSession(explicit?: string): AgentSession | undefined {
	const claudeSession = envTrim("CLAUDE_CODE_SESSION_ID");
	const devinSession = envTrim("DEVIN_SESSION_ID");
	const codexSession =
		envTrim("CODEX_SESSION_ID") ?? envTrim("CODEX_THREAD_ID");
	const cursorSession = envTrim("CURSOR_TRACE_ID");
	// A native session ID names its own harness. Codex launched from a Claude
	// Code shell inherits CLAUDECODE but carries its own CODEX_THREAD_ID; the
	// marker-only checks must not relabel that thread as a claude-code session
	// (agent start keyed it codex:<id>, so status and finish then missed it).
	const harness = devinSession
		? "devin"
		: claudeSession
			? "claude-code"
			: codexSession
				? "codex"
				: cursorSession
					? "cursor"
					: envTrim("CLAUDECODE")
						? "claude-code"
						: envTrim("CODEX_SANDBOX") || envTrim("CODEX_HOME")
							? "codex"
							: envTrim("CURSOR_AGENT")
								? "cursor"
								: "cli";

	const explicitId = explicit?.trim();
	if (explicitId) {
		const session = explicitId.includes(":")
			? explicitId
			: `${harness}:${explicitId}`;
		return {
			session,
			harness: harnessFromSessionPrefix(session) ?? harness,
			derived: false,
		};
	}

	const environmentId = envTrim("TEDIX_AGENT_SESSION");
	if (environmentId) {
		const session = environmentId.includes(":")
			? environmentId
			: `${harness}:${environmentId}`;
		return {
			session,
			harness: harnessFromSessionPrefix(session) ?? harness,
			derived: false,
		};
	}

	const candidates = [
		["devin", devinSession],
		["claude-code", claudeSession],
		["codex", codexSession],
		["cursor", cursorSession],
	]
		.filter(([, id]) => Boolean(id))
		.map(([name, id]) => `${name}:${id}`);
	if (candidates.length > 1) {
		// A launched child inherits its launcher's id; the nearer host owns us.
		const host = nearestHostHarness();
		const own = host
			? candidates.filter((candidate) => candidate.startsWith(`${host}:`))
			: [];
		if (host && own.length === 1)
			return { session: own[0]!, harness: host, derived: false };
		return {
			session: `cli:sh${process.ppid}`,
			harness: "cli",
			derived: true,
			ambiguousNative: candidates,
		};
	}

	const native = devinSession ?? claudeSession ?? codexSession ?? cursorSession;
	if (native)
		return { session: `${harness}:${native}`, harness, derived: false };

	const ppid = typeof process.ppid === "number" ? process.ppid : 0;
	if (ppid) return { session: `${harness}:sh${ppid}`, harness, derived: true };
	return undefined;
}

export function assertUnambiguousSession(
	session: AgentSession | undefined,
): void {
	if (session?.ambiguousNative?.length) {
		throw new Error(
			`Ambiguous native Agent-Session: ${session.ambiguousNative.join(", ")}. Set TEDIX_AGENT_SESSION=<harness>:<id> or use --session to select the current session.`,
		);
	}
}

/**
 * The `metadata` object to stamp onto a board write so the session is queryable.
 * Undefined only when no session can be derived at all (then writes stay clean).
 */
function sessionMetadata(
	ctx: WorkContext,
): Record<string, unknown> | undefined {
	const s = resolveAgentSession(ctx.work.session);
	assertUnambiguousSession(s);
	if (!s) return undefined;
	return {
		agentSession: s.session,
		agentHarness: s.harness,
		...(s.derived ? { agentSessionDerived: true } : {}),
	};
}

export function isDetectedExternalHarness(
	session: AgentSession | undefined,
): boolean {
	return Boolean(session && session.harness !== "cli");
}

export function oauthHarnessGuard(ctx: WorkContext): BoardError | undefined {
	const session = resolveAgentSession(ctx.work.session);
	if (
		ctx.authSource?.startsWith("stored-login:") &&
		isDetectedExternalHarness(session) &&
		!ctx.work.operatorOverride
	) {
		return {
			code: "EXTERNAL_AGENT_IDENTITY_REQUIRED",
			status: 409,
			message:
				"A coding harness cannot exercise owner-only Work Item authority with the owner's OAuth identity. Run `tedix agent start`, export TEDIX_EXTERNAL_AGENT, and start the attempt with that verified credential. An operator may deliberately bypass this boundary with --operator-override; the override is written to the Work Item thread.",
		};
	}
	return undefined;
}

export function ownerActionHint(ctx: WorkContext, error: BoardError): string {
	// Native transport surfaces the gateway refusal as text ("MCP tool error:
	// FORBIDDEN: …"), not as a typed code.
	const forbidden =
		error.code === "FORBIDDEN" || /\bFORBIDDEN\b/.test(error.message);
	if (!forbidden || !ctx.authSource?.startsWith("external-agent:")) return "";
	return "\nThis call ran as the external agent. An agent may complete an accepted item after its own latest Attempt settled succeeded; coding Work also requires --commit. The owner's configured lead agent may also complete Work whose latest Attempt settled succeeded or landed_unverified with a commit on main. Accepted credentials, payment or messaging actions remain owner-only. For an owner action, the owner can rerun with their login: prefix it with `env -u TEDIX_EXTERNAL_AGENT`.";
}

/** Next step when the server refuses an Attempt for a caller with no executor identity. */
export function executorIdentityHint(
	ctx: WorkContext,
	id: string,
	error: BoardError,
): string {
	if (!/verified external-agent session/i.test(error.message)) return "";
	const session = resolveAgentSession(ctx.work.session)?.session;
	let profile: ReturnType<typeof readExternalAgentProfile> = null;
	try {
		profile = readExternalAgentProfile(
			externalAgentProfileSlot(ctx.workspace, session),
		);
	} catch {
		// The hint degrades to the bootstrap step when the local store is unreadable.
	}
	const rerun = `\`TEDIX_EXTERNAL_AGENT=${profile?.key ?? "<principal-key>"} tedix work start ${id}\``;
	const start =
		"`tedix agent start --agent-harness-version <version> --model-provider <provider> --model-id <id> [--model-version <snapshot>]`";
	if (!session)
		return `\nThis call ran with the owner login and no Agent-Session. Set TEDIX_AGENT_SESSION (or run inside a Codex, Claude or Cursor session), run ${start}, then rerun as it: ${rerun}.`;
	if (profile && storedSessionByKey(profile, session))
		return `\nAgent-Session ${session} is already started as principal ${profile.key}, but this call ran with the owner login. Rerun as it: ${rerun}.`;
	if (profile)
		return `\nAgent-Session ${session} is not started for principal ${profile.key}. Run ${start}, then rerun as it: ${rerun}.`;
	return `\nNo agent identity is set up on workspace "${ctx.workspace}" for Agent-Session ${session}. Run ${start}, then rerun as it: ${rerun}.`;
}

/** Merge session provenance into a board-write arg object under `metadata`. */
export function withSession(
	ctx: WorkContext,
	args: Record<string, unknown>,
): Record<string, unknown> {
	const meta = sessionMetadata(ctx);
	if (!meta) return args;
	const existing = isRecord(args.metadata) ? args.metadata : undefined;
	return { ...args, metadata: { ...existing, ...meta } };
}

/** `--executor local:tedi`: the tedi lane on a local runner, not the cloud tedi. */
export const LOCAL_TEDI_EXECUTOR = "local:tedi";

/** Reference to send for an `--executor` value; `local:tedi` stays on the Mac. */
export function workExecutorReferenceArg(
	executor: string,
): WorkExecutorReference {
	return executor === LOCAL_TEDI_EXECUTOR
		? localWorkExecutorReference("tedi")
		: workExecutorReference(executor);
}

export function workExecutorArg(
	value: string | undefined,
	flag = "--executor",
) {
	if (value === undefined) return undefined;
	if (value.trim() === LOCAL_TEDI_EXECUTOR) return LOCAL_TEDI_EXECUTOR;
	const parsed = WorkExecutorSchema.safeParse(value.trim());
	if (!parsed.success)
		throw new Error(
			`${flag} must be one of the built-in executors or a local-<name> lane, got "${value}"`,
		);
	return parsed.data;
}
