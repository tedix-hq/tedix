import { alive } from "./process-alive";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dispatcherRestartSignal } from "./dispatcher-health-source";
import { laneProcessIdentity } from "./lane-process-recovery";
import { configDir } from "./supervise-runtime";
import { machineAdmission } from "./scheduler-admission";
import {
	dutyProblemText,
	readAvailableDutyStatuses,
} from "./supervise-duty-status";
import {
	RUNNER_RECORDS_DIR,
	RUNNERS_FILE,
	findRunnerDuty,
	readRunnerDuties,
	removeRunnerDuty,
	setRunnerEnabled,
} from "./supervise-runner-records";
import { runnerKey } from "./supervise-runner-schema";
import { runnerLogPath } from "./supervise-runner-process";

export type RunnerVerb = "disable" | "enable" | "remove" | "restart";

type RunnerProcessState = "running" | "stopping" | "unverified" | "stopped";

/**
 * Reads the saved child record and checks the process itself. A stop request
 * leaves the record in place until the process exits, so a runner that is
 * still draining reports "stopping" with its pid. A live pid whose identity
 * does not match is "unverified": it may be a reused pid, so it is never
 * signaled.
 */
function runnerProcessState(
	env: NodeJS.ProcessEnv,
	runner: ReturnType<typeof readRunnerDuties>[number],
): { state: RunnerProcessState; pid: number | null } {
	try {
		const child = JSON.parse(
			readFileSync(
				join(
					configDir(env),
					...RUNNER_RECORDS_DIR,
					`${runnerKey(runner)}.json`,
				),
				"utf8",
			),
		);
		if (!Number.isSafeInteger(child.pid) || child.pid <= 1)
			return { state: "stopped", pid: null };
		if (!alive(child.pid)) return { state: "stopped", pid: null };
		if (
			typeof child.identity === "string" &&
			laneProcessIdentity(child.pid, runner.organization, homedir()) ===
				child.identity
		)
			return {
				state: child.stopRequestedAt ? "stopping" : "running",
				pid: child.pid,
			};
		return { state: "unverified", pid: child.pid };
	} catch {
		/* Not running under the supervisor. */
	}
	return { state: "stopped", pid: null };
}

/** How many interrupted runs are back and what the rest wait for. */
function resumeAfterRestartStatus(env: NodeJS.ProcessEnv) {
	try {
		return machineAdmission({
			configRoot: configDir(env),
			background: true,
		}).resumeProgress();
	} catch {
		return null;
	}
}

function renderTable(rows: string[][]): string {
	const widths = rows[0]!.map((_, column) =>
		Math.max(...rows.map((row) => row[column]!.length)),
	);
	return rows
		.map((row) =>
			row
				.map((cell, column) => cell.padEnd(widths[column]!))
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
}

/** `tedix host-agent runners`: the configured runners and whether each runs. */
export function listRunners(
	env: NodeJS.ProcessEnv,
	options: { json?: boolean; tty?: boolean } = {},
): number {
	let runners;
	try {
		runners = readRunnerDuties(env);
	} catch (error) {
		console.error(
			`${join(configDir(env), RUNNERS_FILE)} could not be read: ${(error as Error).message}`,
		);
		return 1;
	}
	const duties = readAvailableDutyStatuses(env);
	const dutiesById = new Map(duties.map((duty) => [duty.id, duty]));
	const rows = runners.map((runner) => {
		const key = runnerKey(runner);
		const duty = dutiesById.get(key);
		const { state, pid } = runnerProcessState(env, runner);
		return {
			runner: key,
			executor: runner.executor,
			organization: runner.organization,
			workspace: runner.workspace,
			...(runner.project ? { project: runner.project } : {}),
			enabled: runner.enabled,
			...(runner.runnerMenuOverride
				? { runnerMenuSource: "machine override" }
				: {}),
			running: state === "running" || state === "stopping",
			state,
			pid,
			log: runnerLogPath(env, runner),
			...(duty?.lastProblem ? { problem: dutyProblemText(duty) } : {}),
		};
	});
	const afterRestart = resumeAfterRestartStatus(env);
	const tty = options.tty ?? process.stdout.isTTY === true;
	if (tty && !options.json) {
		if (!rows.length) {
			console.log(`No runners in ${join(configDir(env), RUNNERS_FILE)}.`);
			return 0;
		}
		console.log(
			renderTable([
				["RUNNER", "EXECUTOR", "PROJECT", "STATE", "PID", "LOG", "PROBLEM"],
				...rows.map((row) => [
					row.runner,
					row.executor,
					row.project ?? "-",
					row.state !== "stopped"
						? row.state
						: row.enabled
							? "stopped"
							: "disabled",
					row.pid === null ? "-" : String(row.pid),
					row.log,
					row.problem ?? "-",
				]),
			]),
		);
		if (afterRestart) console.log(afterRestart.summary);
		return 0;
	}
	console.log(
		JSON.stringify(
			{
				file: join(configDir(env), RUNNERS_FILE),
				runners: rows,
				duties,
				...(afterRestart ? { afterRestart } : {}),
			},
			null,
			2,
		),
	);
	return 0;
}

/**
 * `tedix host-agent runners disable|enable|remove|restart <key>`. The file is
 * edited under its lock; the running supervisor reads it at each check and
 * starts or stops that runner. Restart asks the current runner to drain.
 */
export function changeRunner(
	env: NodeJS.ProcessEnv,
	verb: RunnerVerb,
	key: string,
	options: { requireRunning?: boolean } = {},
): number {
	try {
		const target = findRunnerDuty(readRunnerDuties(env), key);
		if (!target) {
			console.error(
				`No runner "${key}" in ${join(configDir(env), RUNNERS_FILE)}. Run tedix host-agent runners for the keys.`,
			);
			return 1;
		}
		const full = runnerKey(target);
		if (verb === "restart") {
			if (!target.enabled) {
				console.error(
					`Runner ${full} is disabled; run tedix host-agent runners enable ${full} first.`,
				);
				return 1;
			}
			const { state, pid } = runnerProcessState(env, target);
			if (state !== "running" || pid === null) {
				if (options.requireRunning) {
					console.error(
						state === "unverified"
							? "Could not verify the saved runner process."
							: "The runner is not running.",
					);
					return 1;
				}
				console.log(
					`Runner ${full} is not running; the supervisor starts it at its next check.`,
				);
				return 0;
			}
			const signal = dispatcherRestartSignal(
				join(configDir(env), "dispatchers", full),
				pid,
			);
			process.kill(pid, signal);
			console.log(
				signal === "SIGUSR2"
					? `Requested restart of runner ${full} (pid ${pid}). It will wait up to four minutes for active runs.`
					: `Sent a stop request to runner ${full} (pid ${pid}), which is not serving yet. The supervisor starts it again at its next check.`,
			);
			return 0;
		}
		if (verb === "remove") removeRunnerDuty(env, full);
		else setRunnerEnabled(env, full, verb === "enable");
		console.log(
			`Runner ${full} ${verb === "remove" ? "removed" : `${verb}d`}; the running supervisor applies it at its next check.`,
		);
		return 0;
	} catch (error) {
		console.error(`Runner ${verb} failed: ${(error as Error).message}`);
		return 1;
	}
}
