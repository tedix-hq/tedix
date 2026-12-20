/**
 * Session event upload for the request ledger, for Claude Code and Codex: no
 * request the person sends, and nothing the agent promises, gets lost.
 *
 * The hooks stay thin. `capture-reply` (UserPromptSubmit) uploads the message
 * the person typed; `capture-stop` (Stop) uploads the agent's full turn
 * text with a digest of the turn's activity read from the host transcript:
 * tool failures, subagents and other agents it started, and their reports.
 * Both go to `work.record_agent_session_events`, which stores them and
 * returns; the observer and reflector run on Tedix in the background and
 * write the private ledger that `prompt-context` reads back. The hook never
 * waits on any analysis. An event is written to a local outbox first and
 * removed once uploaded, so a failed upload is retried by the next hook or
 * the next session start. An event the server keeps rejecting is moved to
 * the outbox's `rejected/` folder; `outbox.log` there records every event
 * set aside or trimmed.
 * Events are captured asynchronously so a hook never blocks the session.
 *
 * Both run beside decision capture under its opt-in (`tedix setup agents
 * context enable-decision-capture`) and binding, and skip unattended runs.
 * Text is scrubbed with the `tedix learn` and decision-capture redaction
 * before it is written or sent. Failures are silent.
 */
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { asciiJson } from "./agent-status-report";
import { harnessOf } from "./agent-status-session";
import { bindingFor, repositoryName } from "./decision-capture-calls";
import { referencedCommitEvidence } from "./referenced-commits";
import { AGENT_IDENTITY_ENV } from "../shared";
import { PROFILE } from "./hook-identifiers";
import {
	CAPTURE_EVENT_LIMIT,
	type HookDeps,
	hostEvent,
	isoSeconds,
	unattendedRun,
} from "./hook-io";
import type { JsonObject } from "./hook-json";
import {
	extractTurnActivity,
	type LedgerMode,
	ledgerText,
	redactedLine,
	uploadText,
} from "./request-ledger-activity";

export {
	assistantActivity,
	FILTERED_MARK,
	type LedgerMode,
	ledgerText,
} from "./request-ledger-activity";

/** Events one upload carries; the server accepts up to 20. */
const UPLOAD_BATCH = 20;
/** Outbox entries kept per profile; the oldest go first beyond this. */
const OUTBOX_LIMIT = 500;
const UPLOAD_TIMEOUT_MS = 20_000;
/** Passes in which the server took other events but not this one, before it is set aside. */
const REJECTION_LIMIT = 3;
/** One-by-one uploads tried before a pass with no success stops. */
const OFFLINE_PROBES = 3;
/** Set-aside events kept for inspection. */
const REJECTED_LIMIT = 100;
const LOG_LIMIT = 262_144;

export interface SessionEvent {
	kind: LedgerMode;
	harness: string;
	sessionKey: string;
	sourceAt: string;
	text: string;
	activity?: string;
	repository?: string;
}

/**
 * Full redacted assistant text, delegated reports and tool/lane activity since
 * the person's last message. Empty when the transcript is unreadable.
 */
export function readTurnTranscript(transcript: unknown): {
	text: string;
	activity: string;
} {
	const empty = { text: "", activity: "" };
	if (
		typeof transcript !== "string" ||
		!isAbsolute(transcript) ||
		!transcript.endsWith(".jsonl")
	)
		return empty;
	let text: string;
	try {
		text = readFileSync(transcript, "utf8");
	} catch {
		return empty;
	}
	return extractTurnActivity(text);
}

/** The outbox of one profile and organization; undefined when `create` is off and nothing was queued. */
export function outboxDir(
	env: NodeJS.ProcessEnv,
	binding: JsonObject,
	create = true,
): string | undefined {
	const path = join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"session-events",
		`${binding.workspace}--${String(binding.organization ?? "default").replace(/[^A-Za-z0-9_-]/g, "")}`,
	);
	if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
	return create || existsSync(path) ? path : undefined;
}

/** One line in the outbox's own `outbox.log`: what was trimmed or set aside. */
function outboxLog(dir: string, message: string): void {
	try {
		const path = join(dir, "outbox.log");
		if (existsSync(path) && statSync(path).size > LOG_LIMIT)
			renameSync(path, `${path}.1`);
		appendFileSync(path, `${isoSeconds(new Date(), true)} ${message}\n`, {
			mode: 0o600,
		});
	} catch {
		// Logging is best effort.
	}
}

function queued(dir: string): string[] {
	return readdirSync(dir)
		.filter((file) => file.endsWith(".json"))
		.sort();
}

/** Delete the oldest files beyond `limit` and log how many went. */
function trim(dir: string, limit: number, log: string, what: string): void {
	const files = queued(dir);
	const excess = files.slice(0, Math.max(0, files.length - limit));
	for (const file of excess) rmSync(join(dir, file), { force: true });
	if (excess.length)
		outboxLog(log, `trimmed ${excess.length} oldest ${what} beyond ${limit}`);
}

/** Write one event to the outbox; file names sort by write time. */
export function enqueue(dir: string, event: SessionEvent): void {
	const written = `${Date.now()}`.padStart(15, "0");
	const tick = `${process.hrtime.bigint()}`.padStart(20, "0");
	const name = `${written}-${tick}-${randomUUID()}.json`;
	writeFileSync(join(dir, name), JSON.stringify(event), {
		mode: 0o600,
		flag: "wx",
	});
	trim(dir, OUTBOX_LIMIT, dir, "unsent events");
}

/** Move an event out of the upload queue into `rejected/`, with the reason logged. */
function setAside(dir: string, file: string, reason: string): void {
	const aside = join(dir, "rejected");
	mkdirSync(aside, { recursive: true, mode: 0o700 });
	renameSync(join(dir, file), join(aside, file));
	outboxLog(dir, `set aside ${file}: ${reason}`);
	trim(aside, REJECTED_LIMIT, dir, "set-aside events");
}

/**
 * Upload the oldest outbox events once; uploaded ones are removed. When the
 * batch fails and `isolate` is on, events go one by one, so an event the
 * server keeps rejecting is counted and then set aside instead of holding
 * back every newer one.
 */
export async function flush(
	deps: Pick<HookDeps, "read">,
	command: string[],
	dir: string,
	{ timeoutMs = UPLOAD_TIMEOUT_MS, isolate = true } = {},
): Promise<number> {
	const events: Array<[string, SessionEvent]> = [];
	for (const file of queued(dir).slice(0, UPLOAD_BATCH)) {
		try {
			events.push([file, JSON.parse(readFileSync(join(dir, file), "utf8"))]);
		} catch {
			setAside(dir, file, "unreadable");
		}
	}
	if (!events.length) return 0;
	const upload = async (batch: Array<[string, SessionEvent]>) => {
		await deps.read(
			[...command, "code"],
			timeoutMs,
			`async () => await work.record_agent_session_events(${asciiJson({ events: batch.map(([, event]) => event) })})`,
		);
		for (const [file] of batch) rmSync(join(dir, file), { force: true });
	};
	try {
		await upload(events);
		return events.length;
	} catch (error) {
		if (!isolate || events.length === 1) throw error;
	}
	const failed: Array<[string, string]> = [];
	let uploaded = 0;
	for (const event of events) {
		try {
			await upload([event]);
			uploaded++;
		} catch (error) {
			failed.push([
				event[0],
				redactedLine(String((error as Error)?.message ?? error)),
			]);
			// Nothing gets through: offline or signed out, not a bad event.
			if (!uploaded && failed.length === OFFLINE_PROBES) break;
		}
	}
	// A failure counts against an event only when the server took another one
	// in the same pass.
	if (uploaded)
		for (const [file, reason] of failed) {
			const count = Number(/\.r(\d+)\.json$/.exec(file)?.[1] ?? 0) + 1;
			if (count >= REJECTION_LIMIT)
				setAside(dir, file, `rejected ${count} times: ${reason}`);
			else
				renameSync(
					join(dir, file),
					join(dir, file.replace(/(\.r\d+)?\.json$/, `.r${count}.json`)),
				);
		}
	return uploaded;
}

export async function runRequestLedger(
	mode: LedgerMode,
	deps: HookDeps,
): Promise<void> {
	const hostEnv = { ...deps.env };
	try {
		const { event, session } = hostEvent(
			deps.stdin,
			deps.env,
			CAPTURE_EVENT_LIMIT,
			{ requireIdentity: true },
		);
		if (unattendedRun(event, hostEnv)) return;
		if (
			mode === "turn" &&
			typeof event.last_assistant_message === "string" &&
			/^\s*<heartbeat/.test(event.last_assistant_message)
		)
			return;
		const turn =
			mode === "turn" ? readTurnTranscript(event.transcript_path) : null;
		const lastText = ledgerText(
			mode,
			mode === "turn" &&
				harnessOf(event, hostEnv) === "opencode" &&
				typeof event.opencode_turn_text === "string"
				? { ...event, last_assistant_message: event.opencode_turn_text }
				: event,
		);
		const text = turn?.text
			? `${turn.text}${lastText && !turn.text.includes(lastText) ? `\n\n${lastText}` : ""}`
			: lastText;
		if (!text) return;
		// Child reads inherit this process's environment, as in decision capture.
		for (const key of AGENT_IDENTITY_ENV) delete deps.env[key];
		let dir: string | undefined;
		// Queued once the local opt-in is known, before any live check can fail.
		const binding = await bindingFor(deps, session!, (optedIn) => {
			if (!PROFILE.test(String(optedIn.workspace))) return;
			const now = (deps.now ?? (() => new Date()))();
			const sourceAt = isoSeconds(now, true);
			const commitEvidence =
				mode === "turn"
					? referencedCommitEvidence(optedIn.root, text, sourceAt)
					: "";
			const source = text + commitEvidence;
			const activity = turn?.activity ?? "";
			const outbox = outboxDir(deps.env, optedIn)!;
			enqueue(outbox, {
				kind: mode,
				harness: harnessOf(event, hostEnv),
				sessionKey: session!,
				sourceAt,
				text: uploadText(source),
				...(activity ? { activity } : {}),
				...(optedIn.contextSource === "default"
					? {}
					: {
							repository: repositoryName(optedIn.origin, optedIn.root).slice(
								0,
								200,
							),
						}),
			});
			dir = outbox;
		});
		if (binding && dir) await flush(deps, binding.command, dir);
	} catch {
		// Upload is best effort; a queued event goes with the next hook.
	}
}
