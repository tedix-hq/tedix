import { renameSync, rmSync, writeFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { MACHINE_DEVICE_REVOKED_MESSAGE } from "@tedix/api-contract/schemas/machines";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { ZodError } from "zod";
import { dispatcherReporterId } from "./dispatcher-health";
import { CliReadError } from "./hooks/cli-json-read";
import { beginFileLock } from "./local-file-lock";
import {
	forgetLinkedMachineDevice,
	linkedMachineDevice,
} from "./machine-device";
import { supportsMachineTerminals } from "./machine-terminal-daemon";
import { createMachineTerminals } from "./machine-terminals";
import { machineToolHandlers } from "./machine-tool-handlers";
import {
	appendMachineToolAudit,
	machineToolAuditPath,
	machineToolsPaused,
} from "./machine-tools-audit";
import {
	MACHINE_TOOL_CONNECTED_MS,
	machineRunningCallPath,
	machineServingPath,
	machineToolsIdentity,
	type MachineWritePolicy,
	machineWritePolicyReason,
} from "./machine-tools-identity";
import {
	createMachineToolClaimer,
	createMachineToolsLoop,
	MACHINE_TOOL_ACTIVE_MS,
	MACHINE_TOOL_IDLE_MS,
	openMachineSocket,
} from "./machine-tools-loop";
import { readRunnerPolicy } from "./runner-policy-client";
import { RUNNER_UPDATE_EXIT_CODE } from "./supervise-runner-restart";

const POLICY_RETRY_MS = 5_000;
const POLICY_MAX_AGE_MS = 5 * 60_000;
// The child spends this budget on CLI startup, auth and the gateway read.
const POLICY_READ_TIMEOUT_MS = 60_000;
/** How long a write waits for the policy after a start; the server gives a call two minutes. */
const POLICY_HOLD_MS = 30_000;
/** How often open terminals are checked here and reported to Tedix. */
const TERMINAL_CHECK_MS = 30_000;

function policyReadFailure(error: unknown): string {
	if (error instanceof ZodError) return "invalid-policy-response";
	if (error instanceof CliReadError) {
		if (error.status === 429 || error.code === "RATE_LIMITED")
			return "rate-limited";
		if (
			error.status === 401 ||
			error.status === 403 ||
			error.code === "UNAUTHORIZED" ||
			error.code === "FORBIDDEN"
		)
			return "authorization";
		return "cli-read-failed";
	}
	if (error instanceof Error) {
		if (error.message === "Tedix CLI read deadline elapsed") return "deadline";
		if (error.message === "Tedix CLI returned invalid JSON")
			return "invalid-json";
	}
	return "read-failed";
}

export function createMachineWritePolicy(
	read: (signal: AbortSignal) => Promise<"allow" | "off" | undefined>,
	onChange: () => void,
	log?: (event: string, reason: string) => void,
) {
	let cached: { writePolicy: "allow" | "off"; writePolicyExpiresAt: number };
	let lastFailure: string | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const shutdown = new AbortController();
	let held: Promise<void> | undefined;
	let release = () => {};
	const current = (): {
		writePolicy: MachineWritePolicy;
		writePolicyExpiresAt?: number;
	} =>
		cached && Date.now() < cached.writePolicyExpiresAt
			? cached
			: { writePolicy: "unavailable" };

	// Refresh independently of claims, which can take longer than the retry delay.
	async function refresh() {
		let mode: "allow" | "off" | undefined;
		let failure = "no-policy";
		try {
			mode = await read(shutdown.signal);
		} catch (error) {
			failure = policyReadFailure(error);
		}
		if (shutdown.signal.aborted) return;
		if (mode) {
			const previous = current().writePolicy;
			cached = {
				writePolicy: mode,
				writePolicyExpiresAt: Date.now() + POLICY_MAX_AGE_MS,
			};
			if (mode !== previous) onChange();
			if (lastFailure) log?.("machine-write-policy-recovered", mode);
			lastFailure = undefined;
			release();
		} else if (failure !== lastFailure) {
			log?.("machine-write-policy-read-failed", failure);
			lastFailure = failure;
		}
		timer = setTimeout(
			refresh,
			mode ? MACHINE_TOOL_CONNECTED_MS : POLICY_RETRY_MS,
		);
	}

	return {
		start: refresh,
		current,
		/**
		 * Until the policy is known, for a short while at most; undefined when it
		 * is. All waiting calls share one promise, so they go on in the order they
		 * came and typed lines are not swapped.
		 */
		wait(): Promise<void> | undefined {
			if (current().writePolicy !== "unavailable") return undefined;
			return (held ??= new Promise<void>((done) => {
				const limit = setTimeout(done, POLICY_HOLD_MS);
				release = () => {
					clearTimeout(limit);
					done();
				};
			}).finally(() => {
				held = undefined;
			}));
		},
		stop: () => {
			shutdown.abort();
			clearTimeout(timer);
			release();
		},
	};
}

/**
 * Machine tools: a tedi asks a named machine to read something, the call is
 * queued on the server, and the one runner on that machine that serves machine
 * tools claims it, answers it and sends the answer with its next claim. Where
 * the server offers it, the machine keeps one connection open instead, and
 * calls and answers travel over it without waiting for a poll.
 *
 * Each tool is a handler in `machineToolHandlers`. A handler runs a fixed
 * argument list as an asynchronous child process with a deadline, never a
 * shell. Files and history are read from Git objects of the runner's own
 * source checkout, never from a working folder. Every answer is masked for
 * secret shapes and cut to the stored limit.
 *
 * A machine whose saved runner settings say `machineWriteMode: "allow"` also
 * lists and answers the write tools of `lane-machine-workspaces.ts` when
 * the organization runner policy allows it.
 */

/**
 * `tedix lane serve --machine-tools-only`: answers machine tool calls in a
 * process of its own, so a runner busy with agent runs cannot delay them. The
 * supervisor keeps one per machine, started with the arguments of the runner
 * the saved settings pick; a second one waits for the first to leave. It
 * leaves, to be started again, when those settings change or a newer CLI is
 * installed, once no answer is in progress or unsent.
 */
export async function serveMachineTools(
	serve: { scope: string[]; repo: string },
	installedVersion: () => string | undefined | Promise<string | undefined>,
	env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
	const identity = machineToolsIdentity(env);
	const saved = JSON.stringify(identity);
	const scoped = (name: string) => serve.scope[serve.scope.indexOf(name) + 1];
	if (
		!identity.serving ||
		identity.serving.organization !== scoped("--organization") ||
		identity.serving.workspace !== scoped("--workspace")
	) {
		process.stderr.write(
			"Machine tools are served for the runner the saved settings pick; these arguments are not that runner's\n",
		);
		return 1;
	}
	const scope = identity.serving;
	const configDir = env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
	const log = (event: string, reason: string) =>
		process.stderr.write(
			`${JSON.stringify({ at: new Date().toISOString(), event, reason })}\n`,
		);
	const claim = createMachineToolClaimer(serve.scope);
	const servingPath = machineServingPath(env);
	const clearServing = () => rm(servingPath, { force: true }).catch(() => {});
	const runningCallPath = machineRunningCallPath(env);
	/** Written as each call starts and ends, whole or not at all. */
	const reportRunningCall = (startedAt: number | undefined) => {
		if (startedAt === undefined)
			return rmSync(runningCallPath, { force: true });
		writeFileSync(
			`${runningCallPath}.tmp`,
			JSON.stringify({ pid: process.pid, startedAt }),
			{ mode: 0o600 },
		);
		renameSync(`${runningCallPath}.tmp`, runningCallPath);
	};
	let claimed = false;
	let wake = () => {};
	const policy = createMachineWritePolicy(
		async (signal) => {
			const current = await readRunnerPolicy(scope, env, {
				timeoutMs: POLICY_READ_TIMEOUT_MS,
				cwd: homedir(),
				signal,
			});
			return current ? (current.policy.machineWriteMode ?? "allow") : undefined;
		},
		() => wake(),
		log,
	);
	let policyStarted = false;
	const terminals = supportsMachineTerminals()
		? createMachineTerminals({ configDir, env, log })
		: undefined;
	const terminalsFailed = (error: unknown) =>
		log(
			"machine-terminals-failed",
			(error instanceof Error ? error.message : String(error)).slice(0, 200),
		);
	const allTerminalsOff = () =>
		!identity.write || policy.current().writePolicy === "off";
	let terminalsCheckedAt = Number.NEGATIVE_INFINITY;
	let terminalsReconciled = false;
	/** Closes terminals past their limits; what stays open is reported. */
	async function openTerminals(): Promise<string[]> {
		if (!terminals || Date.now() - terminalsCheckedAt < TERMINAL_CHECK_MS)
			return [];
		terminalsCheckedAt = Date.now();
		if (!terminalsReconciled) {
			await terminals.reconcile();
			terminalsReconciled = true;
		}
		await terminals.sweep(allTerminalsOff());
		return terminals.ids();
	}
	const loop = createMachineToolsLoop({
		reporterId: dispatcherReporterId(env),
		machineName: identity.machineName,
		claim: async (input) => {
			claimed = true;
			const device = identity.deviceId
				? linkedMachineDevice(env, scope.organization)
				: undefined;
			const open = await openTerminals().catch((error: unknown) => {
				terminalsFailed(error);
				return [];
			});
			try {
				const result = await claim({
					...input,
					...(device?.deviceId === identity.deviceId && device
						? { device: { id: device.deviceId, key: device.key } }
						: {}),
					...(open.length ? { terminals: open.slice(0, 50) } : {}),
				});
				if (isRecord(result) && Array.isArray(result.closeTerminals))
					void terminals
						?.close(result.closeTerminals.map(String))
						.catch(terminalsFailed);
				if (isRecord(result) && Array.isArray(result.calls)) {
					await writeFile(
						`${servingPath}.tmp`,
						JSON.stringify({
							pid: process.pid,
							identity: saved,
							...policy.current(),
							at: Date.now(),
						}),
						{ mode: 0o600 },
					)
						.then(() => rename(`${servingPath}.tmp`, servingPath))
						.catch(() => {});
				} else await clearServing();
				return result;
			} catch (error) {
				await clearServing();
				// A revoked link is forgotten; the changed identity restarts this loop.
				if (device && String(error).includes(MACHINE_DEVICE_REVOKED_MESSAGE)) {
					forgetLinkedMachineDevice(env, device.deviceId);
					await terminals?.sweep(true).catch(terminalsFailed);
				}
				throw error;
			}
		},
		handlers: machineToolHandlers({
			checkout: serve.repo,
			configDir,
			organization: scope.organization,
			env,
			write: identity.write,
			approvedFolders: identity.approvedFolders,
			terminals,
		}),
		writeHeld: () => (identity.write ? policy.wait() : undefined),
		writeUnavailable: () => {
			if (!identity.write) return undefined;
			const { writePolicy } = policy.current();
			const reason = machineWritePolicyReason(writePolicy);
			return reason && writePolicy === "unavailable"
				? `This computer is reconnecting to Tedix, so nothing was run. Try again in a minute. ${reason}`
				: reason;
		},
		paused: () => machineToolsPaused(configDir),
		log,
		audit: (record) =>
			appendMachineToolAudit(machineToolAuditPath(configDir), record),
		openSocket: openMachineSocket,
		onConnectionClosed: () => wake(),
		onCommandStarted: () => wake(),
		onRunningChange: reportRunningCall,
	});
	let stopping = false;
	const stop = () => {
		stopping = true;
		wake();
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
	const lock = beginFileLock(join(configDir, "machine-tools", "lock"));
	try {
		log("machine-tools-serving", identity.machineName);
		while (!stopping) {
			// The version read takes a while and calls go on arriving, so whether
			// this process is free to leave is asked after it.
			if (
				(JSON.stringify(machineToolsIdentity(env)) !== saved ||
					(await installedVersion())) &&
				(await loop.leave())
			)
				return RUNNER_UPDATE_EXIT_CODE;
			let delay = MACHINE_TOOL_ACTIVE_MS;
			if (lock.ready()) {
				if (identity.write && !policyStarted) {
					policyStarted = true;
					void policy.start();
				}
				const modeBeforeClaim = policy.current().writePolicy;
				delay = await loop.cycle().catch(() => MACHINE_TOOL_IDLE_MS);
				if (modeBeforeClaim !== policy.current().writePolicy) continue;
			}
			if (stopping) break;
			await new Promise<void>((done) => {
				const timer = setTimeout(done, delay);
				wake = () => {
					clearTimeout(timer);
					done();
				};
			});
		}
		return 0;
	} finally {
		policy.stop();
		process.off("SIGTERM", stop);
		process.off("SIGINT", stop);
		await loop.stopCommands();
		loop.close();
		if (claimed) await clearServing();
		lock.release();
	}
}
