import { sha256Hex } from "@tedix/worker-kit/crypto";
import { shellQuote } from "./computer-code-search";
import {
	roundTrip,
	runningExecutionReceipt,
} from "./computer-environment-receipts";
import type { ComputerEnvironment } from "./computer-environment-types";

export interface ComputerExecInput {
	command: string;
	env?: Record<string, string>;
	cwd?: string;
	timeoutMs?: number;
}

interface WatchedExecution {
	executionId: string;
	command: string;
	environment: ComputerEnvironment;
}

/**
 * The Durable Object retains ownership before dispatch and schedules a wake only
 * after detachment (`computer-execution-wake.ts`). Collection tells the watcher
 * that the model already has the terminal receipt and needs no notification.
 */
export interface DetachedExecutionWatch {
	/** Persist cleanup protection before native dispatch; do not notify yet. */
	retained?(execution: WatchedExecution): Promise<unknown>;
	detached(execution: WatchedExecution): Promise<unknown>;
	collected(executionId: string): Promise<unknown>;
}

export function hashExecutionInput(input: ComputerExecInput): Promise<string> {
	return sha256Hex(
		JSON.stringify({
			command: input.command,
			cwd: input.cwd,
			timeoutMs: input.timeoutMs,
			env: input.env
				? Object.fromEntries(
						Object.entries(input.env).sort(([a], [b]) => a.localeCompare(b)),
					)
				: undefined,
		}),
	);
}

export function commandWithEnvironment({
	command,
	env,
}: ComputerExecInput): string {
	if (!env || !Object.keys(env).length) return command;
	const assignments = Object.entries(env)
		.map(([key, value]) => shellQuote(`${key}=${value}`))
		.join(" ");
	return `env ${assignments} sh -c ${shellQuote(command)}`;
}

/**
 * Turn a workstation result into the receipt the model reads, with timings
 * for each result shape. `segments.startedAt` marks when receipt assembly began.
 */
export function formatExecutionResult(
	executionId: string,
	result: Record<string, unknown>,
	options: {
		cancel?: boolean;
		segments: {
			dispatchMs: number;
			waitMs: number;
			startedAt: number;
			containerWaitedMs?: unknown;
			workstation?: unknown;
		};
	},
): Record<string, unknown> {
	const trip = roundTrip({
		containerWaitedMs: options.segments.containerWaitedMs,
		dispatchMs: options.segments.dispatchMs,
		readMs: Date.now() - options.segments.startedAt,
		waitMs: options.segments.waitMs,
		workstation: options.segments.workstation,
	});
	if (result.found === false)
		return {
			ok: false,
			executionId,
			outcome: "unknown",
			roundTrip: trip,
			instruction: "Read this execution ID; do not repeat the command.",
		};
	// A status read that hit the transport deadline says nothing about the
	// command, which is still running on the computer. A cancel that timed
	// out is different: the cancel is unconfirmed, so keep the failure.
	if (!options.cancel && result.ok === false && result.requestTimedOut === true)
		return runningExecutionReceipt(executionId, { roundTrip: trip });
	const { stdoutTail, stderrTail, ...receipt } = result;
	const running =
		result.running === true && result.terminal !== true && result.ok !== false;
	return {
		...receipt,
		...(running
			? runningExecutionReceipt(executionId, {
					roundTrip: trip,
					startedAt: result.startedAt,
				})
			: {}),
		executionId,
		roundTrip: trip,
		stdout: stdoutTail ?? result.stdout ?? "",
		stderr: stderrTail ?? result.stderr ?? "",
	};
}
