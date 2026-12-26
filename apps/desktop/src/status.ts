import type { RunnerPlanUsage } from "@tedix/api-contract/schemas/runner-plan-usage";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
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
import {
	currentRunnerHealth,
	type DispatcherHealthReport,
	readActiveRuns,
	readJson,
	readRunnerHealth,
	resolveRunnerOnlineStatus,
	runnerProblems,
} from "./status-helpers";

export {
	currentRunnerHealth,
	type DispatcherHealthReport,
	problemsSince,
	readActiveRuns,
	readRunnerHealth,
	resolveRunnerOnlineStatus,
	type RunnerHealthSnapshot,
	type RunnerOnlineStatus,
	runnerProblems,
} from "./status-helpers";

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
	/** When the run with that problem was last seen, started or ended, in epoch ms. */
	problemAt?: number;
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
	const observedAt = Date.now();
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
		status.notes.push(
			"Could not read the list of apps from the Tedix command-line tool",
		);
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
			(await readJson(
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
				{ ...row, running: row.running && item.state !== "stopping" },
				observedAt,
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
