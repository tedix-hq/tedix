import { createHash, randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WorkAttemptRunnerSample } from "@tedix/api-contract/schemas/work-agent-sessions";
import * as z from "zod";
import {
	laneTranscriptParser,
	parseLaneTranscript,
	type LaneObservation,
	type LaneUsageSample,
} from "./lane-telemetry";
import { withFileLockSync } from "./local-file-lock";
import { resolveAgentSession } from "./work-identity";

/**
 * Token counts for Attempts a person's own Codex or Claude Code session holds.
 * No runner watches these sessions, so the counts come from the session's
 * transcript on this computer. A small local record keeps when each Attempt
 * was held, because one session can hold several at the same time.
 */
const HeldAttemptSchema = z.object({
	attemptId: z.string(),
	startedAt: z.number(),
	/** The confirmed lease; an Attempt that stopped renewing ends here. */
	heldUntil: z.number(),
	endedAt: z.number().optional(),
});
type HeldAttempt = z.infer<typeof HeldAttemptSchema>;

const RETAIN_ENDED_MS = 7 * 24 * 60 * 60_000;

interface SessionTranscript {
	path: string;
	harness: LaneObservation["executor"];
}

/** The calling session's own transcript, when its agent keeps one here. */
function sessionTranscript(
	explicitSession: string | undefined,
): SessionTranscript | undefined {
	const session = resolveAgentSession(explicitSession);
	if (!session || session.derived) return;
	const harness = session.harness as LaneObservation["executor"];
	const parser = laneTranscriptParser(harness);
	if (!parser) return;
	// A hand-picked session name has no transcript of its own; the agent's
	// native ID then names the file.
	const ids = [
		session.session.split(":")[1],
		...(parser.sessionEnv ?? []).map((name) => process.env[name]),
	];
	for (const id of ids) {
		const path = id?.trim() && parser.locate(id.trim(), process.env);
		if (path) return { path, harness };
	}
}

function ledgerPath(transcript: SessionTranscript): string {
	return join(
		process.env.TEDIX_CONFIG_DIR ?? join(homedir(), ".tedix"),
		"session-usage",
		`${createHash("sha256").update(transcript.path).digest("hex")}.json`,
	);
}

function readLedger(path: string): HeldAttempt[] {
	try {
		return z
			.array(HeldAttemptSchema)
			.parse(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return [];
	}
}

function updateLedger(
	explicitSession: string | undefined,
	change: (entries: HeldAttempt[]) => HeldAttempt[],
): void {
	try {
		const transcript = sessionTranscript(explicitSession);
		if (!transcript) return;
		const path = ledgerPath(transcript);
		mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
		withFileLockSync(
			`${path}.lock`,
			() => {
				const oldest = Date.now() - RETAIN_ENDED_MS;
				const entries = change(readLedger(path)).filter(
					(entry) => (entry.endedAt ?? entry.heldUntil) >= oldest,
				);
				const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
				writeFileSync(temp, JSON.stringify(entries), { mode: 0o600 });
				renameSync(temp, path);
			},
			"session usage",
		);
	} catch {
		// Usage is a measurement; it never blocks admission, renewal or settlement.
	}
}

export function recordAttemptHeld(
	session: string | undefined,
	attempt: { attemptId: string; startedAt?: unknown; expiresAt?: unknown },
): void {
	const time = (value: unknown) =>
		typeof value === "string" ? Date.parse(value) : NaN;
	const startedAt = time(attempt.startedAt);
	const heldUntil = time(attempt.expiresAt);
	if (!Number.isFinite(heldUntil)) return;
	updateLedger(session, (entries) => {
		const known = entries.find(
			(entry) => entry.attemptId === attempt.attemptId,
		);
		// Without a start time the window would be a guess, so leave it out.
		if (!known && !Number.isFinite(startedAt)) return entries;
		return [
			...entries.filter((entry) => entry !== known),
			{
				attemptId: attempt.attemptId,
				startedAt: known?.startedAt ?? startedAt,
				heldUntil,
			},
		];
	});
}

export function recordAttemptEnded(
	session: string | undefined,
	attemptId: string,
): void {
	updateLedger(session, (entries) =>
		entries.map((entry) =>
			entry.attemptId === attemptId ? { ...entry, endedAt: Date.now() } : entry,
		),
	);
}

/** The transcript and the subagent files still written since the start. */
function transcriptFiles(
	transcript: SessionTranscript,
	since: number,
): string[] {
	const subagents =
		laneTranscriptParser(transcript.harness)?.subagentFiles?.(
			transcript.path,
		) ?? [];
	return [
		transcript.path,
		...subagents.filter((path) => statSync(path).mtimeMs >= since),
	];
}

/**
 * The requests that count for one Attempt. Attempts held at the same time take
 * turns, so their counts add up to what the session really used.
 */
export function requestsOfAttempt(
	requests: ReadonlyArray<{ at: number; sample: LaneUsageSample }>,
	entries: readonly HeldAttempt[],
	attemptId: string,
	now: number,
): LaneUsageSample[] {
	const ordered = [...entries].sort(
		(a, b) =>
			a.startedAt - b.startedAt || a.attemptId.localeCompare(b.attemptId),
	);
	return requests.flatMap(({ at, sample }, index) => {
		const holders = ordered.filter(
			(entry) =>
				entry.startedAt <= at &&
				at <=
					(entry.attemptId === attemptId
						? now
						: (entry.endedAt ?? entry.heldUntil)),
		);
		return holders[index % holders.length]?.attemptId === attemptId
			? [sample]
			: [];
	});
}

const COUNTS = ["input", "cached", "output", "reasoning"] as const;

/** One total per model: a long session has too many requests to send singly. */
function totalsByModel(samples: readonly LaneUsageSample[]) {
	const totals = new Map<string, LaneUsageSample>();
	for (const sample of samples) {
		const total = totals.get(sample.model) ?? {
			model: sample.model,
			granularity: "aggregate" as const,
			input: 0,
			cached: 0,
			output: 0,
			reasoning: 0,
			cacheWrite: 0,
			cacheWrite1h: 0,
		};
		for (const key of COUNTS) total[key] += sample[key];
		total.cacheWrite += sample.cacheWrite;
		total.cacheWrite1h = (total.cacheWrite1h ?? 0) + (sample.cacheWrite1h ?? 0);
		totals.set(sample.model, total);
	}
	return [...totals.values()];
}

/** What the calling session used for this Attempt so far, or undefined. */
export async function readSessionAttemptUsage(
	session: string | undefined,
	attemptId: string,
) {
	try {
		const transcript = sessionTranscript(session);
		if (!transcript) return;
		const entries = readLedger(ledgerPath(transcript));
		const held = entries.find((entry) => entry.attemptId === attemptId);
		if (!held) return;
		const now = Date.now();
		const parsed = await Promise.all(
			transcriptFiles(transcript, held.startedAt).map((path, index) =>
				parseLaneTranscript(path, transcript.harness).catch((error) => {
					// A subagent that has not written a request yet has no identity.
					if (index) return;
					throw error;
				}),
			),
		);
		const [main] = parsed;
		// No request at all means this reader does not understand the file,
		// which must stay unknown and never read as zero.
		if (!main?.requests.length) return;
		const samples = parsed.flatMap((file) =>
			file ? requestsOfAttempt(file.requests, entries, attemptId, now) : [],
		);
		const usageSamples = totalsByModel(samples);
		const usage = { input: 0, cached: 0, output: 0, reasoning: 0 };
		for (const total of usageSamples)
			for (const key of COUNTS) usage[key] += total[key];
		return {
			executor: transcript.harness,
			provider: main.telemetry.provider,
			model: main.telemetry.model,
			reasoningEffort: main.telemetry.reasoningEffort,
			usage,
			usageSamples,
			startedAt: new Date(held.startedAt).toISOString(),
			finishedAt: new Date(Math.max(now, held.startedAt)).toISOString(),
			source: "import" as const,
		};
	} catch {
		// An unreadable transcript leaves the count unknown.
	}
}

export async function sessionRunnerSample(
	session: string | undefined,
	attemptId: string,
): Promise<{ runnerSample?: WorkAttemptRunnerSample }> {
	const observed = await readSessionAttemptUsage(session, attemptId);
	return observed
		? {
				runnerSample: {
					modelId: observed.model,
					usage: observed.usage,
					wallTimeMs:
						Date.parse(observed.finishedAt) - Date.parse(observed.startedAt),
				},
			}
		: {};
}
