import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { laneChildEnv } from "./lane-child-env";
import { laneCommand } from "./lane-command";
import { alive } from "./machine-tools-identity";
import { readRunnersPause } from "./runners-pause";
import {
	type PushQueueState,
	readPushQueues,
} from "./supervisor-machine-events";

/** How far back read_runner_state counts runs unless the caller says. */
const DEFAULT_WINDOW_MINUTES = 30;
/**
 * How long a receipt without an agent process still counts as a run being
 * started: preparation is a few gateway reads of at most five minutes each.
 */
const START_WINDOW_MS = 15 * 60_000;
/** A runner's log rotates at 4 MiB, so this reads a whole current log. */
const LOG_TAIL_BYTES = 5 * 1024 * 1024;
/** Event types listed for a runner when the caller names none. */
const EVENT_TYPES_SHOWN = 25;
/** Grouped reasons shown for the named event, per runner and across runners. */
const RUNNER_REASONS = 5;
const ALL_REASONS = 8;
const REASON_CHARS = 160;
/** Newest log lines returned per log for a needle, and each line's length. */
const NEEDLE_LINES = 50;
const NEEDLE_LINE_CHARS = 300;
const FAILURE_EVENTS = [
	"lease-expired",
	"heartbeat-failed",
	"skipped-or-failed",
	"run-steps-failed",
	"admissions-held",
	"restart-held",
];
const ago = (since: string, now: number) =>
	`${Math.max(0, Math.round((now - Date.parse(since)) / 1000))}s`;

/** One line per repository's push queue: depth, the train running now and the last few trains. */
function pushQueueLines(queues: PushQueueState[], now: number): string[] {
	return queues.map((queue) => {
		const running = queue.holderSince
			? queue.holderLanes
				? `a train of ${queue.holderLanes} lanes has run for ${ago(queue.holderSince, now)}`
				: `a single push has run for ${ago(queue.holderSince, now)}`
			: "nothing is running";
		const waiting = queue.oldestWaitingSince
			? `${queue.waiting} waiting, the oldest for ${ago(queue.oldestWaitingSince, now)}`
			: `${queue.waiting} waiting`;
		const last = queue.lastTrains.length
			? queue.lastTrains
					.map(({ lanes, seconds }) => `${seconds}s (${lanes} lanes)`)
					.join(", ")
			: "none yet";
		return `Push queue ${queue.repo}: ${waiting}; ${running}. Last trains, oldest first: ${last}.`;
	});
}

/** The run steps read_runner_state counts, in the order a run takes them. */
const RUN_EVENTS = ["routed", "admitted", "settled", "run-failed"] as const;

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

const readJson = async (path: string) =>
	parseJson(await readFile(path, "utf8").catch(() => ""));

async function readTail(
	path: string,
): Promise<{ text: string; found: boolean; truncated: boolean }> {
	const file = await open(path, "r").catch(() => undefined);
	if (!file) return { text: "", found: false, truncated: false };
	try {
		const { size } = await file.stat();
		const length = Math.min(size, LOG_TAIL_BYTES);
		const buffer = Buffer.alloc(length);
		await file.read(buffer, 0, length, size - length);
		return {
			text: buffer.toString("utf8"),
			found: true,
			truncated: size > length,
		};
	} finally {
		await file.close();
	}
}

/** Reads a log and, when the window reaches back past its first line, the generation it rotated to. */
async function readLogWindow(
	path: string,
	since: number,
	timeOf: (line: string) => number,
) {
	const current = await readTail(path);
	const lines = current.text.split("\n");
	let rotated: Awaited<ReturnType<typeof readTail>> | undefined;
	const first = lines.map(timeOf).find((at) => !Number.isNaN(at));
	if (first === undefined || first > since) {
		rotated = await readTail(`${path}.1`);
		if (rotated.found) lines.unshift(...rotated.text.split("\n"));
	}
	return { lines, current, rotated };
}

/** Log lines inside the window that contain the needle, newest last. */
function matchingLines(
	lines: string[],
	needle: string,
	since: number,
	timeOf: (line: string) => number,
) {
	return lines
		.filter((line) => line.includes(needle) && timeOf(line) >= since)
		.slice(-NEEDLE_LINES)
		.map((line) => line.slice(0, NEEDLE_LINE_CHARS));
}

const dispatcherTime = (line: string) => {
	const row = parseJson(line);
	if (!isRecord(row) || typeof row.at !== "string") return Number.NaN;
	return Date.parse(row.at);
};
const supervisorTime = (line: string) =>
	Date.parse(line.slice(0, line.indexOf(" ")));

/** A reason with its ids and numbers masked, so repeats of one cause group together. */
const reasonKey = (reason: string) =>
	(
		reason
			.replace(
				/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
				"<id>",
			)
			.replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/gi, "<id>")
			.replace(/\d+(?:\.\d+)?/g, "N") || "no reason recorded"
	).slice(0, REASON_CHARS);

type Reasons = Map<string, { count: number; latest: string }>;
const reasonLines = (reasons: Reasons, limit: number, indent: string) =>
	[...reasons]
		.sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
		.slice(0, limit)
		.map(
			([reason, { count, latest }]) =>
				`${indent}x${count}, latest ${latest.slice(11, 16)}Z: ${reason}`,
		);

type RunCounts = Record<(typeof RUN_EVENTS)[number], number>;
async function runnerSection(
	base: NodeJS.ProcessEnv,
	directory: string,
	windowMs: number,
	focus?: string,
	needle?: string,
): Promise<
	| {
			text: string;
			counts: RunCounts;
			types: Map<string, number>;
			reasons: Reasons;
	  }
	| undefined
> {
	const source = await readJson(join(directory, "health-source.json"));
	if (!isRecord(source) || typeof source.executor !== "string") return;
	// The newest receipt of each Work Item says where its run stands.
	const latest = new Map<string, { version: number; file: string }>();
	for (const file of await readdir(directory).catch(() => [] as string[])) {
		const match = /^([0-9a-f-]{36})-(\d+)\.json$/.exec(file);
		if (match && (latest.get(match[1]!)?.version ?? -1) < Number(match[2]))
			latest.set(match[1]!, { version: Number(match[2]), file });
	}
	const runnerAlive = typeof source.pid === "number" && alive(source.pid);
	const live: Array<{
		id: string;
		phase: string;
		by: string;
		pid?: number;
		minutes?: number;
	}> = [];
	const held: string[] = [];
	const entries = [...latest];
	for (let index = 0; index < entries.length; index += 24)
		await Promise.all(
			entries.slice(index, index + 24).map(async ([id, { file }]) => {
				const row = await readJson(join(directory, file));
				if (!isRecord(row)) return;
				const phase = String(row.phase);
				const pid = typeof row.pid === "number" ? row.pid : undefined;
				const by = [row.executorKey ?? source.executor, row.model]
					.filter((part) => typeof part === "string")
					.join(" ");
				// A receipt with no agent process is a run only while its runner
				// is still starting it; one left by a stopped runner or a failed
				// start stays on disk in the same phase.
				const age =
					pid === undefined &&
					runnerAlive &&
					(phase === "settling" ||
						(["preparing", "admitted"].includes(phase) &&
							row.outcome === undefined))
						? Date.now() -
							((await stat(join(directory, file)).catch(() => undefined))
								?.mtimeMs ?? 0)
						: undefined;
				if (
					pid !== undefined &&
					["preparing", "admitted", "running", "settling"].includes(phase) &&
					alive(pid)
				)
					live.push({ id, phase, by, pid });
				else if (age !== undefined && age <= START_WINDOW_MS)
					live.push({ id, phase, by, minutes: Math.floor(age / 60_000) });
				else if (row.held === true)
					held.push(
						`${id}: ${typeof row.note === "string" ? row.note.replace(/\s+/g, " ").slice(0, 200) : "no reason recorded"}`,
					);
			}),
		);
	// Minutes each agent process has run, from one `ps` call.
	const minutes = new Map<number, number>();
	const pids = live.flatMap((entry) => entry.pid ?? []);
	if (pids.length) {
		const listed = await laneCommand(
			"ps",
			["-o", "pid=,etime=", "-p", pids.join(",")],
			{ timeout: 10_000, env: base },
		).catch(() => undefined);
		for (const line of (listed?.stdout ?? "").split("\n")) {
			const match = /^\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):\d+\s*$/.exec(
				line,
			);
			if (match)
				minutes.set(
					Number(match[1]),
					Number(match[2] ?? 0) * 1440 +
						Number(match[3] ?? 0) * 60 +
						Number(match[4]),
				);
		}
	}
	const events = new Map<string, { count: number; reason: string }>();
	const counts: RunCounts = {
		routed: 0,
		admitted: 0,
		settled: 0,
		"run-failed": 0,
	};
	const outcomes = new Map<string, number>();
	const failed: string[] = [];
	const since = Date.now() - windowMs;
	const types = new Map<string, number>();
	const focusTimes: string[] = [];
	const reasons: Reasons = new Map();
	// The window may reach back past the last rotation of the log.
	const { lines, current, rotated } = await readLogWindow(
		join(directory, "dispatcher.log"),
		since,
		dispatcherTime,
	);
	let oldest = Number.POSITIVE_INFINITY;
	for (const line of lines) {
		const row = parseJson(line);
		if (!isRecord(row) || typeof row.event !== "string") continue;
		const at = typeof row.at === "string" ? Date.parse(row.at) : Number.NaN;
		if (!Number.isNaN(at)) oldest = Math.min(oldest, at);
		if (!(at >= since)) continue;
		const reason = String(row.reason ?? "").replace(/\s+/g, " ");
		const event = row.event as (typeof RUN_EVENTS)[number];
		types.set(row.event, (types.get(row.event) ?? 0) + 1);
		if (row.event === focus) {
			focusTimes.push(String(row.at).slice(11, 16));
			const key = reasonKey(reason);
			reasons.set(key, {
				count: (reasons.get(key)?.count ?? 0) + 1,
				latest: String(row.at),
			});
		}
		if (RUN_EVENTS.includes(event)) counts[event] += 1;
		if (event === "settled")
			outcomes.set(
				reason.slice(0, 40) || "unknown",
				(outcomes.get(reason.slice(0, 40) || "unknown") ?? 0) + 1,
			);
		if (event === "run-failed")
			failed.push(
				`${String(row.itemId ?? "unknown").slice(0, 8)} at ${String(row.at).slice(11, 16)}Z: ${reason.slice(0, 300) || "no reason recorded"}`,
			);
		if (FAILURE_EVENTS.includes(row.event))
			events.set(row.event, {
				count: (events.get(row.event)?.count ?? 0) + 1,
				reason: reason.slice(0, 200),
			});
	}
	const minutesShown = Math.round(windowMs / 60_000);
	// Lines older than the oldest one read may have been cut off or rotated away.
	const partial =
		oldest > since &&
		(current.truncated || rotated?.truncated || rotated?.found)
			? ` (log read back to ${new Date(oldest).toISOString().slice(11, 16)}Z only)`
			: "";
	const typeList = [...types]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, EVENT_TYPES_SHOWN)
		.map(([event, count]) => `${event} ${count}`)
		.join(", ");
	const text = [
		`Runner ${source.executor} (CLI ${source.cliVersion ?? "unknown"}, ${runnerAlive ? "running" : "not running"})`,
		`  Live runs: ${live.length}`,
		...live.slice(0, 20).map(({ id, phase, by, pid, minutes: waited }) => {
			const spent = pid === undefined ? waited : minutes.get(pid);
			return `    ${id} ${phase}, ${by}${spent !== undefined ? `, ${spent} min` : ""}`;
		}),
		`  Held: ${held.length}`,
		...held.slice(0, 5).map((line) => `    ${line}`),
		...(held.length > 5 ? [`    and ${held.length - 5} more`] : []),
		`  Last ${minutesShown} minutes${partial}: routed ${counts.routed}, admitted ${counts.admitted}, settled ${counts.settled}${
			outcomes.size
				? ` (${[...outcomes].map(([outcome, count]) => `${outcome} x${count}`).join(", ")})`
				: ""
		}, run-failed ${counts["run-failed"]}`,
		...failed.slice(-10).map((line) => `    failed ${line}`),
		`  Events by type, last ${minutesShown} minutes${partial}${types.size > EVENT_TYPES_SHOWN ? ` (top ${EVENT_TYPES_SHOWN} of ${types.size})` : ""}: ${typeList || "none"}`,
		...(focus
			? [
					`  ${focus}${partial}: ${types.get(focus) ?? 0}${focusTimes.length ? ` (first ${focusTimes[0]}Z, last ${focusTimes.at(-1)}Z)` : ""}`,
					...(reasons.size ? [`  ${focus} top reasons:`] : []),
					...reasonLines(reasons, RUNNER_REASONS, "    "),
				]
			: []),
		...(needle
			? (() => {
					const found = matchingLines(lines, needle, since, dispatcherTime);
					return [
						`  dispatcher.log lines containing "${needle}"${partial}: ${found.length ? `${found.length}${found.length === NEEDLE_LINES ? " newest" : ""}` : "none"}`,
						...found.map((line) => `    ${line}`),
					];
				})()
			: []),
		`  Other failure events: ${
			[...events]
				.map(
					([event, { count, reason }]) =>
						`${event} x${count} (latest: ${reason})`,
				)
				.join("; ") || "none"
		}`,
	].join("\n");
	return { text, counts, types, reasons };
}

/** The state of every runner on this machine, as the read_runner_state tool reports it. */
export async function readRunnerState(
	{ configDir, env }: { configDir: string; env: NodeJS.ProcessEnv },
	input: MachineToolInput,
): Promise<string> {
	const base = laneChildEnv(env);
	const minutes = Number(input.minutes ?? DEFAULT_WINDOW_MINUTES);
	const focus = typeof input.event === "string" ? input.event : undefined;
	const needle =
		typeof input.needle === "string" && input.needle ? input.needle : undefined;
	const root = join(configDir, "dispatchers");
	const names = await readdir(root).catch(() => [] as string[]);
	const sections = (
		await Promise.all(
			names
				.sort()
				.map((name) =>
					runnerSection(
						base,
						join(root, name),
						minutes * 60_000,
						focus,
						needle,
					),
				),
		)
	).flatMap((section) => section ?? []);
	const supervisor = needle
		? await (async () => {
				const since = Date.now() - minutes * 60_000;
				const { lines } = await readLogWindow(
					join(configDir, "supervisor.log"),
					since,
					supervisorTime,
				);
				const found = matchingLines(lines, needle, since, supervisorTime);
				return [
					`supervisor.log lines containing "${needle}", last ${minutes} minutes: ${found.length || "none"}`,
					...found.map((line) => `  ${line}`),
				].join("\n");
			})()
		: undefined;
	const pause = readRunnersPause(configDir);
	const paused = pause
		? `Runners are paused by the person since ${pause.pausedAt}. The Mac is awake and answering; no run starts here until they resume.`
		: undefined;
	const queues = pushQueueLines(
		readPushQueues(configDir, Date.now()),
		Date.now(),
	);
	if (!sections.length)
		return [
			paused ?? "No runners here",
			...queues,
			...(supervisor ? [supervisor] : []),
		].join("\n\n");
	const total = (event: (typeof RUN_EVENTS)[number]) =>
		sections.reduce((sum, section) => sum + section.counts[event], 0);
	const all = new Map<string, number>();
	const reasons: Reasons = new Map();
	for (const { types, reasons: own } of sections) {
		for (const [event, count] of types)
			all.set(event, (all.get(event) ?? 0) + count);
		for (const [reason, { count, latest }] of own) {
			const seen = reasons.get(reason);
			reasons.set(reason, {
				count: (seen?.count ?? 0) + count,
				latest: seen && seen.latest > latest ? seen.latest : latest,
			});
		}
	}
	return [
		...(paused ? [paused] : []),
		`All runners, last ${minutes} minutes: ${RUN_EVENTS.map((event) => `${event} ${total(event)}`).join(", ")}`,
		`All runners, events by type: ${
			[...all]
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
				.slice(0, EVENT_TYPES_SHOWN)
				.map(([event, count]) => `${event} ${count}`)
				.join(", ") || "none"
		}`,
		...(focus
			? [
					[
						`All runners, ${focus}, last ${minutes} minutes: ${all.get(focus) ?? 0}`,
						...(reasons.size ? [`Top ${focus} reasons:`] : []),
						...reasonLines(reasons, ALL_REASONS, "  "),
					].join("\n"),
				]
			: []),
		...queues,
		...(supervisor ? [supervisor] : []),
		...sections.map((section) => section.text),
	].join("\n\n");
}
