import type { SupervisorDutyHealth } from "@tedix/api-contract/schemas/dispatcher-health";
import {
	type RunnerPlanUsage,
	RunnerPlanUsageSchema,
} from "@tedix/api-contract/schemas/runner-plan-usage";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { RunnerRow, RunningTask, RunningTaskPhase } from "./status";

export async function readJson(
	path: string,
): Promise<Record<string, unknown> | undefined> {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

function alive(pid: unknown): boolean {
	if (typeof pid !== "number") return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

const LIVE_PHASES = new Set<string>([
	"preparing",
	"admitted",
	"running",
	"settling",
]);

function isLivePhase(value: unknown): value is RunningTaskPhase {
	return typeof value === "string" && LIVE_PHASES.has(value);
}

function parseTimestamp(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0)
		return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return undefined;
}

async function fileStartedAt(path: string): Promise<number | undefined> {
	try {
		const info = await stat(path);
		if (info.birthtimeMs > 0) return info.birthtimeMs;
		if (info.mtimeMs > 0) return info.mtimeMs;
	} catch {
		return undefined;
	}
	return undefined;
}

export interface RunnerHealthSnapshot {
	version?: string;
	lastAdmissionAt?: number;
	lastSuccessfulAdmissionPassAt?: number;
	startedAt?: number;
	pid?: number;
	problem?: string;
}

/** Reads the runner's own `health-source.json` for version, activity and problems. */
export async function readRunnerHealth(
	folder: string,
): Promise<RunnerHealthSnapshot> {
	const health = await readJson(join(folder, "health-source.json"));
	if (!health) return {};
	const rulesProblem =
		typeof health.rulesProblem === "string" ? health.rulesProblem.trim() : "";
	const admissionPass =
		health.admissionPass && typeof health.admissionPass === "object"
			? (health.admissionPass as { problem?: unknown })
			: undefined;
	const admissionProblem =
		typeof admissionPass?.problem === "string"
			? admissionPass.problem.trim()
			: "";
	return {
		version:
			typeof health.cliVersion === "string" ? health.cliVersion : undefined,
		lastAdmissionAt: parseTimestamp(health.lastAdmissionAt),
		lastSuccessfulAdmissionPassAt: parseTimestamp(
			health.lastSuccessfulAdmissionPassAt,
		),
		startedAt: parseTimestamp(health.startedAt),
		...(Number.isSafeInteger(health.pid) && { pid: Number(health.pid) }),
		problem:
			rulesProblem ||
			(typeof health.t3Problem === "string" ? health.t3Problem : "") ||
			admissionProblem ||
			undefined,
	};
}

/**
 * The runner health that describes process `pid`. A health file left by the
 * process it replaced gives no start time or problem: the start time comes
 * from the supervisor's record of the child it spawned, so the replacement
 * keeps its startup grace and never shows the old process's failure.
 */
export function currentRunnerHealth(
	health: RunnerHealthSnapshot,
	pid: number | undefined,
	child: { pid?: unknown; startedAt?: unknown },
): RunnerHealthSnapshot {
	const childStartedAt =
		pid !== undefined && child.pid === pid
			? parseTimestamp(child.startedAt)
			: undefined;
	if (pid === undefined || health.pid === pid)
		return { ...health, startedAt: health.startedAt ?? childStartedAt };
	return { ...health, startedAt: childStartedAt, problem: undefined };
}

/**
 * Splits a runner's problems into the current process's own and the cause
 * kept from the process it replaced. The supervisor keeps an exit reason
 * until the replacement has run a while, so a problem it recorded before the
 * current process started describes the earlier process, not this one.
 * `problemAt` dates the run the problem belongs to, for `problemsSince`.
 */
export function runnerProblems(
	duty:
		| {
				state?: unknown;
				observedAt?: unknown;
				lastRunAt?: unknown;
				lastExitAt?: unknown;
				lastProblem?: unknown;
				problemSince?: unknown;
		  }
		| undefined,
	health: Pick<RunnerHealthSnapshot, "problem" | "startedAt">,
	row: Pick<RunnerRow, "running" | "startedAt">,
	observedAt: number,
): Pick<RunnerRow, "problem" | "previousProblem" | "problemAt"> {
	const dutyProblem =
		typeof duty?.lastProblem === "string" ? duty.lastProblem.trim() : "";
	const lastRunAt = parseTimestamp(duty?.lastRunAt) ?? 0;
	const lastExitAt = parseTimestamp(duty?.lastExitAt) ?? 0;
	if (row.running && (duty?.state ?? "running") === "running") {
		if (health.problem)
			return { problem: health.problem, problemAt: observedAt };
		if (!dutyProblem) return {};
		const since = parseTimestamp(duty?.problemSince);
		return row.startedAt !== undefined &&
			since !== undefined &&
			since <= row.startedAt
			? { previousProblem: dutyProblem, problemAt: lastExitAt }
			: { problem: dutyProblem, problemAt: observedAt };
	}
	// The supervisor keeps this runner stopped and says why at every check.
	if (duty?.state === "stopped" && dutyProblem)
		return {
			problem: dutyProblem,
			problemAt: parseTimestamp(duty.observedAt) ?? 0,
		};
	// A run that ended before it wrote its health left an older run's file.
	const ownProblem =
		(health.startedAt ?? lastRunAt) >= lastRunAt ? health.problem : undefined;
	const problem = ownProblem || dutyProblem;
	return problem
		? {
				problem,
				problemAt: Math.max(lastRunAt, lastExitAt) || health.startedAt || 0,
			}
		: {};
}

/**
 * The runners without problems of runs from before the supervisor started at
 * `startedAt`: Retry and reopening the app begin again, and only a failure of
 * the new run counts.
 */
export function problemsSince(
	runners: readonly RunnerRow[],
	startedAt: number,
): RunnerRow[] {
	return runners.map((runner) =>
		(runner.problemAt ?? startedAt) < startedAt
			? {
					...runner,
					problem: undefined,
					previousProblem: undefined,
					problemAt: undefined,
				}
			: runner,
	);
}

// The panel polls every five seconds. Keep only file identities for inactive
// receipts: a dispatcher can reuse a filename when it retries deferred work.
const inactiveByFolder = new Map<string, Map<string, string>>();

/**
 * Run records in a runner's folder, counted while their agent process is
 * alive and their phase is one of a run in progress. T3 runs are observed by
 * the dispatcher, which does not own the T3 server process.
 */
export async function readActiveRuns(
	folder: string,
	isAlive: (pid: unknown) => boolean = alive,
): Promise<RunningTask[]> {
	const names = (await readdir(folder).catch(() => [])).filter(
		(name) => name.endsWith(".json") && name !== "health-source.json",
	);
	const previous = inactiveByFolder.get(folder);
	const inactive = new Map<string, string>();
	const tasks: RunningTask[] = [];
	const dispatcher = await readJson(join(folder, "health-source.json"));
	async function readTask(name: string) {
		const filePath = join(folder, name);
		const info = await stat(filePath, { bigint: true }).catch(() => undefined);
		const identity =
			info && `${info.ino}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`;
		if (identity && previous?.get(name) === identity) {
			inactive.set(name, identity);
			return;
		}
		const text = await readFile(filePath, "utf8").catch(() => "");
		if (!text) return;
		try {
			const parsed: unknown = JSON.parse(text);
			if (!isRecord(parsed)) return;
			if (!isLivePhase(parsed.phase)) {
				if (identity) inactive.set(name, identity);
				return;
			}
			const record: {
				pid?: unknown;
				itemId?: unknown;
				session?: unknown;
				t3Turn?: { runId?: unknown };
				title?: unknown;
				limitState?: { startedAt?: unknown };
				telemetry?: { startedAt?: unknown };
				routing?: { at?: unknown };
			} = parsed;
			const observedT3 =
				typeof record.session === "string" &&
				record.session.startsWith("t3:") &&
				typeof record.t3Turn?.runId === "string" &&
				isAlive(dispatcher?.pid);
			if (isAlive(record.pid) || observedT3) {
				const startedAt =
					parseTimestamp(record.limitState?.startedAt) ??
					parseTimestamp(record.telemetry?.startedAt) ??
					parseTimestamp(record.routing?.at) ??
					(await fileStartedAt(filePath));
				return {
					itemId: String(record.itemId ?? name.replace(/-\d+\.json$/, "")),
					title: typeof record.title === "string" ? record.title : undefined,
					phase: parsed.phase,
					receipt: name,
					...(observedT3 ? { executor: "t3" } : {}),
					startedAt,
				} satisfies RunningTask;
			}
		} catch {
			/* A record being written. */
		}
	}
	// Bound open files on the first scan and preserve directory order.
	for (let i = 0; i < names.length; i += 32) {
		const batch = await Promise.all(names.slice(i, i + 32).map(readTask));
		for (const task of batch) if (task) tasks.push(task);
	}
	inactiveByFolder.set(folder, inactive);
	return tasks;
}

export interface DispatcherHealthReport {
	reporterId?: unknown;
	lane?: unknown;
	executor?: unknown;
	running?: unknown;
	observedAt?: unknown;
	reportedAt?: unknown;
	stale?: unknown;
	staleAfterSeconds?: unknown;
	duty?: Pick<SupervisorDutyHealth, "planUsage"> | null;
}

export interface RunnerOnlineStatus {
	online: boolean;
	healthObservedAt?: number;
	reportedAt?: number;
	planUsage?: RunnerPlanUsage;
}

interface HealthCandidate {
	observedAt?: number;
	reportedAt?: number;
	hasTimestamps: boolean;
	online: boolean;
	planUsage: unknown;
}

function isFresherHealthCandidate(
	candidate: HealthCandidate,
	current: HealthCandidate,
): boolean {
	if (candidate.hasTimestamps !== current.hasTimestamps)
		return candidate.hasTimestamps;
	const observedDiff =
		(candidate.observedAt ?? -1) - (current.observedAt ?? -1);
	if (observedDiff !== 0) return observedDiff > 0;
	const reportedDiff =
		(candidate.reportedAt ?? -1) - (current.reportedAt ?? -1);
	if (reportedDiff !== 0) return reportedDiff > 0;
	return candidate.online && !current.online;
}

/**
 * Resolves a local runner's online readiness from organization dispatcher-health
 * reports, matching only this host's `reporterId`, runner `lane`, and `executor`,
 * and choosing the freshest matching report rather than the first-listed row.
 */
export function resolveRunnerOnlineStatus(
	reports: readonly DispatcherHealthReport[],
	runner: Pick<RunnerRow, "key" | "executor" | "startedAt">,
	options: { reporterId: string; now?: number },
): RunnerOnlineStatus {
	if (!runner.key || !runner.executor || !options.reporterId)
		return { online: false };
	const now = options.now ?? Date.now();
	let best: HealthCandidate | undefined;
	for (const report of reports) {
		if (
			report.reporterId !== options.reporterId ||
			report.lane !== runner.key ||
			(report.executor !== runner.executor &&
				!(
					typeof report.executor === "string" &&
					report.executor === "t3" &&
					runner.executor === "t3"
				))
		)
			continue;
		const observedAt = parseTimestamp(report.observedAt);
		const reportedAt = parseTimestamp(report.reportedAt);
		const staleAfterSeconds =
			typeof report.staleAfterSeconds === "number" &&
			Number.isFinite(report.staleAfterSeconds) &&
			report.staleAfterSeconds > 0
				? report.staleAfterSeconds
				: 300;
		const online = Boolean(
			report.running === true &&
			report.stale !== true &&
			observedAt !== undefined &&
			reportedAt !== undefined &&
			now - observedAt <= staleAfterSeconds * 1000 &&
			now - reportedAt <= staleAfterSeconds * 1000 &&
			(runner.startedAt === undefined ||
				observedAt >= runner.startedAt - 10_000),
		);
		const candidate: HealthCandidate = {
			observedAt,
			reportedAt,
			hasTimestamps: observedAt !== undefined && reportedAt !== undefined,
			online,
			planUsage: report.duty?.planUsage?.[runner.executor],
		};
		if (!best || isFresherHealthCandidate(candidate, best)) best = candidate;
	}
	if (!best) return { online: false };
	const planUsage = best.online
		? RunnerPlanUsageSchema.safeParse(best.planUsage).data
		: undefined;
	return {
		online: best.online,
		healthObservedAt: best.observedAt,
		reportedAt: best.reportedAt,
		...(planUsage && { planUsage }),
	};
}
