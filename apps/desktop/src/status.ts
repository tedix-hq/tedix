import { isRecord } from "@tedix/api-contract/utils/is-record";
import { createHash } from "node:crypto";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { SupervisorDutyHealth } from "@tedix/api-contract/schemas/dispatcher-health";
import {
	type RunnerPlanUsage,
	RunnerPlanUsageSchema,
} from "@tedix/api-contract/schemas/runner-plan-usage";
import {
	type CliAuthStatus,
	type CliProfile,
	hasStoredProfileLogin,
	parseAuthStatus,
	profileArgs,
	savedProfiles,
	sharedProfile,
	storedLoginEnv,
} from "./cli-profiles";
import {
	type MachineToolActivity,
	machineToolsPaused,
	readMachineToolActivity,
} from "./machine-tools-activity";
import { readRunnerFile, servingRunner } from "./runners-file";
import { configDir, findTedix, lastLine, run } from "./shell";

export interface RunnerRow {
	index: number;
	executor: string;
	organization: string;
	workspace?: string;
	enabled: boolean;
	running: boolean;
	/** The supervisor's name for this runner, once it reported one. */
	key?: string;
	version?: string;
	problem?: string;
	/** Why the process this runner replaced ended, kept while the new one starts. */
	previousProblem?: string;
	/** When this runner last picked up a task, in epoch ms. */
	lastAdmissionAt?: number;
	lastSuccessfulAdmissionPassAt?: number;
	/** When this runner process started, in epoch ms. */
	startedAt?: number;
	/** The runner process the supervisor reports running now. */
	pid?: number;
	/** The runner process that wrote this runner's health file. */
	healthPid?: number;
	/** When the organization last recorded this runner's health report, in epoch ms. */
	reportedAt?: number;
	/** When the supervisor last observed this runner for that report, in epoch ms. */
	healthObservedAt?: number;
	/** The organization has a fresh running report for this runner since it started. */
	online?: boolean;
	planUsage?: RunnerPlanUsage;
}

export type RunningTaskPhase =
	| "preparing"
	| "admitted"
	| "running"
	| "settling";

/** A task a runner on this Mac is working on now. */
export interface RunningTask {
	itemId: string;
	title?: string;
	executor?: string;
	organization?: string;
	workspace?: string;
	/** The runner key (`RunnerRow.key`) that owns this task receipt. */
	runnerKey?: string;
	/** The receipt's file name in that runner's folder. */
	receipt?: string;
	phase?: RunningTaskPhase;
	/** When the run started, in epoch ms. */
	startedAt?: number;
}

/** What the app shows about this computer, read from the CLI and the files it keeps. */
export interface Status {
	cliFound: boolean;
	cliVersion: string;
	runners: RunnerRow[];
	runnerFileProblem?: string;
	servingIndex?: number;
	machineName: string;
	machineWrite: boolean;
	notes: string[];
	activeRuns: number;
	/** The tasks running on this Mac now. */
	activeTasks: RunningTask[];
	machineToolsUp: boolean;
	machineToolsEvent: string;
	/** The owner paused machine tools: this Mac answers no new call. */
	machineToolsPaused: boolean;
	/** The calls this Mac answered most recently, newest first. */
	machineToolCalls: MachineToolActivity[];
}

async function json(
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
	const health = await json(join(folder, "health-source.json"));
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
 */
export function runnerProblems(
	duty: { lastProblem?: unknown; problemSince?: unknown } | undefined,
	health: Pick<RunnerHealthSnapshot, "problem">,
	row: Pick<RunnerRow, "running" | "startedAt">,
): Pick<RunnerRow, "problem" | "previousProblem"> {
	const dutyProblem =
		typeof duty?.lastProblem === "string" ? duty.lastProblem.trim() : "";
	if (health.problem) return { problem: health.problem };
	if (!dutyProblem) return {};
	const since = parseTimestamp(duty?.problemSince);
	if (
		row.running &&
		row.startedAt !== undefined &&
		since !== undefined &&
		since <= row.startedAt
	)
		return { previousProblem: dutyProblem };
	return { problem: dutyProblem };
}

/**
 * Run records in a runner's folder, counted while their agent process is
 * alive and their phase is one of a run in progress. T3 runs are observed by
 * the dispatcher, which does not own the T3 server process.
 */
export async function readActiveRuns(
	folder: string,
	isAlive: (pid: unknown) => boolean = alive,
): Promise<RunningTask[]> {
	const names = await readdir(folder).catch(() => []);
	const tasks: RunningTask[] = [];
	const dispatcher = await json(join(folder, "health-source.json"));
	for (const name of names) {
		if (!name.endsWith(".json") || name === "health-source.json") continue;
		const filePath = join(folder, name);
		const text = await readFile(filePath, "utf8").catch(() => "");
		if (!text) continue;
		try {
			const parsed: unknown = JSON.parse(text);
			if (!isRecord(parsed)) continue;
			const record: {
				phase?: unknown;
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
			if (isLivePhase(record.phase) && (isAlive(record.pid) || observedT3)) {
				const startedAt =
					parseTimestamp(record.limitState?.startedAt) ??
					parseTimestamp(record.telemetry?.startedAt) ??
					parseTimestamp(record.routing?.at) ??
					(await fileStartedAt(filePath));
				tasks.push({
					itemId: String(record.itemId ?? name.replace(/-\d+\.json$/, "")),
					title: typeof record.title === "string" ? record.title : undefined,
					phase: record.phase,
					receipt: name,
					...(observedT3 ? { executor: "t3" } : {}),
					startedAt,
				});
			}
		} catch {
			/* A record being written. */
		}
	}
	return tasks;
}

async function machineToolsEvent(): Promise<string> {
	try {
		const file = await open(join(configDir(), "dev.tedix.machine-tools.log"));
		try {
			const { size } = await file.stat();
			const length = Math.min(size, 4096);
			const { buffer } = await file.read(
				Buffer.alloc(length),
				0,
				length,
				size - length,
			);
			return String(JSON.parse(lastLine(buffer.toString("utf8"))).event ?? "");
		} finally {
			await file.close();
		}
	} catch {
		return "";
	}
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

/** Matches the CLI's `dispatcherReporterId` so status only accepts heartbeats from this host and config folder. */
export function localReporterId(
	host = hostname(),
	dispatchersRoot = join(configDir(), "dispatchers"),
): string {
	return createHash("sha256")
		.update(`${host}:${dispatchersRoot}`)
		.digest("hex")
		.slice(0, 32);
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

const dispatcherHealthCache = new Map<
	string,
	{ at: number; reports: DispatcherHealthReport[] }
>();
const DISPATCHER_HEALTH_CACHE_MS = 60_000;

/** The organization's own record of which local runners reported online. */
async function dispatcherHealthReports(
	profile: CliProfile,
): Promise<DispatcherHealthReport[] | undefined> {
	const key = `${profile.name}\u0000${profile.org}`;
	const cached = dispatcherHealthCache.get(key);
	if (cached && Date.now() - cached.at < DISPATCHER_HEALTH_CACHE_MS)
		return cached.reports;
	const tedix = findTedix();
	if (!tedix) return undefined;
	const result = await run(
		tedix,
		[
			...profileArgs(profile),
			"work",
			"runner-health-list",
			"--input",
			"{}",
			"--json",
		],
		{ cwd: homedir(), timeoutMs: 20_000, env: storedLoginEnv },
	);
	if (!result.ok) return undefined;
	try {
		const reports = (JSON.parse(result.output) as { data?: unknown }).data;
		if (!Array.isArray(reports)) return undefined;
		dispatcherHealthCache.set(key, {
			at: Date.now(),
			reports: reports as DispatcherHealthReport[],
		});
		return reports as DispatcherHealthReport[];
	} catch {
		return undefined;
	}
}

export async function loadStatus(localOnly: boolean): Promise<Status> {
	const { entries, problem: runnerFileProblem } = readRunnerFile();
	const serving = servingRunner(entries);
	const status: Status = {
		cliFound: true,
		cliVersion: "",
		runners: entries.map((entry) => ({
			index: entry.index,
			executor: entry.executor,
			organization: entry.organization,
			workspace: entry.workspace,
			enabled: entry.enabled,
			running: false,
		})),
		runnerFileProblem,
		servingIndex: serving?.index,
		machineName:
			serving?.machineName ??
			entries.find(
				(entry) =>
					entry.enabled &&
					entry.organization === serving?.organization &&
					entry.machineName,
			)?.machineName ??
			"",
		machineWrite: serving?.machineWriteMode === "allow",
		notes: [],
		activeRuns: 0,
		activeTasks: [],
		machineToolsUp:
			process.platform !== "win32" &&
			(await run("pgrep", ["-f", "--", "--machine-tools-only"])).ok,
		machineToolsEvent: await machineToolsEvent(),
		machineToolsPaused: machineToolsPaused(configDir()),
		machineToolCalls: await readMachineToolActivity(configDir()),
	};
	const tedix = findTedix();
	if (!tedix) return { ...status, cliFound: false };
	const [version, runnerList] = await Promise.all([
		run(tedix, ["--version"], { timeoutMs: 20_000 }),
		run(tedix, ["supervise", "runners"], { timeoutMs: 20_000 }),
	]);
	if (version.ok) status.cliVersion = lastLine(version.output);

	// `tedix supervise runners` prints the saved runners in file order with
	// whether each is running, plus the supervisor's duty-status file.
	let report: { runners?: unknown[]; duties?: unknown[] } = {};
	try {
		report = JSON.parse(runnerList.output);
	} catch {
		status.notes.push("Could not read the runner list from the CLI");
	}
	const listed = (report.runners ?? []) as Record<string, unknown>[];
	const duties = (report.duties ?? []) as Record<string, unknown>[];
	for (const [index, item] of listed.entries()) {
		const row = status.runners[index];
		if (
			!row ||
			item.executor !== row.executor ||
			item.organization !== row.organization
		)
			continue;
		const folder = join(configDir(), "dispatchers", String(item.runner));
		row.running = item.running === true;
		row.key = String(item.runner);
		const pid = Number.isSafeInteger(item.pid) ? Number(item.pid) : undefined;
		const health = currentRunnerHealth(
			await readRunnerHealth(folder),
			pid,
			(await json(
				join(configDir(), "supervisor", "runners", `${row.key}.json`),
			)) ?? {},
		);
		if (health.version) row.version = health.version;
		if (health.lastAdmissionAt !== undefined)
			row.lastAdmissionAt = health.lastAdmissionAt;
		row.lastSuccessfulAdmissionPassAt = health.lastSuccessfulAdmissionPassAt;
		if (health.startedAt !== undefined) row.startedAt = health.startedAt;
		row.pid = pid;
		row.healthPid = health.pid;
		if (!row.enabled) continue;
		Object.assign(
			row,
			runnerProblems(
				duties.find((duty) => duty.id === item.runner),
				health,
				row,
			),
		);
		for (const task of await readActiveRuns(folder))
			status.activeTasks.push({
				...task,
				executor: task.executor ?? row.executor,
				organization: row.organization,
				workspace: row.workspace,
				runnerKey: row.key,
			});
		status.activeRuns = status.activeTasks.length;
	}
	for (const duty of duties)
		if (duty.kind === "task" && typeof duty.lastProblem === "string")
			status.notes.push(`${String(duty.id)}: ${duty.lastProblem}`);
	const pending = status.runners.filter(
		(runner) => runner.enabled && runner.key,
	);
	if (localOnly || !pending.length) return status;
	const workspaces = [
		...new Set(
			pending
				.map((runner) => runner.workspace)
				.filter((name): name is string => Boolean(name)),
		),
	];
	const authByWorkspace = new Map<string, CliAuthStatus>();
	await Promise.all(
		(workspaces.length ? workspaces : [""]).map(async (workspace) => {
			const auth = await run(
				tedix,
				[
					...(workspace ? ["--workspace", workspace] : []),
					"auth",
					"status",
					"--json",
				],
				{ timeoutMs: 20_000, env: storedLoginEnv },
			);
			const parsed = parseAuthStatus(auth.output);
			authByWorkspace.set(workspace || (parsed.workspace ?? ""), parsed);
		}),
	);
	const healthByScope = new Map<
		string,
		Promise<DispatcherHealthReport[] | undefined>
	>();
	const now = Date.now();
	const reporterId = localReporterId();
	await Promise.all(
		pending.map(async (row) => {
			const authStatus = row.workspace
				? authByWorkspace.get(row.workspace)
				: [...authByWorkspace.values()][0];
			if (!authStatus) return;
			const profile = savedProfiles(authStatus).find(
				(candidate) =>
					candidate.name === (row.workspace ?? authStatus.workspace) &&
					(candidate.org === row.organization ||
						(!sharedProfile(candidate) && candidate.name === row.organization)),
			);
			if (!profile || !hasStoredProfileLogin(authStatus, profile)) return;
			const scope = `${profile.name}\u0000${row.organization}`;
			let request = healthByScope.get(scope);
			if (!request) {
				request = dispatcherHealthReports({
					...profile,
					org: row.organization,
				});
				healthByScope.set(scope, request);
			}
			const reports = await request;
			if (!reports) return;
			const resolved = resolveRunnerOnlineStatus(reports, row, {
				reporterId,
				now,
			});
			Object.assign(row, resolved);
		}),
	);
	return status;
}

/** The one line the status strip shows. */
export function summary(status: Status): string {
	if (!status.cliFound) return "Tedix CLI not found on PATH or in ~/.local/bin";
	const enabled = status.runners.filter((runner) => runner.enabled);
	const running = enabled.filter((runner) => runner.running).length;
	return [
		`${running} of ${enabled.length} runners running`,
		`${status.activeRuns} active ${status.activeRuns === 1 ? "run" : "runs"}`,
		`machine tools ${status.machineToolsPaused ? "paused" : status.machineToolsUp ? "running" : "not running"}`,
		`CLI ${status.cliVersion}`,
	]
		.filter(Boolean)
		.join(" · ");
}
