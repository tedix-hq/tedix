import type {
	WorkstationExecInput,
	WorkstationIdentity,
	WorkstationProcessCancelInput,
	WorkstationProcessStartInput,
	WorkstationProcessStatusInput,
	WorkstationProcessWaitInput,
	WorkstationReleaseInput,
	WorkstationStatusInput,
	WorkstationToolInput,
} from "./workstation-inputs";
import {
	callWorkstation,
	DEFAULT_WAKE_TIMEOUT_MS,
	type WorkstationEnv,
} from "./workstation-request";

export { tediHostForSlug, type WorkstationEnv } from "./workstation-request";

const DEFAULT_EXEC_REQUEST_TIMEOUT_MS = 120_000;

export async function requestWorkstationAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationToolInput = {},
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(
		env,
		identity,
		"provision",
		{
			attemptId: input.attemptId,
			executionId: input.executionId,
			preparation: input.preparation,
			kernelRunId: input.kernelRunId,
			reason: input.reason || "isolate-requested workstation",
			setupPlan: input.setupPlan,
			workItemId: input.workItemId,
		},
		options,
	);
}

export async function readWorkstationStatusAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationStatusInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "status", input, {
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function reconcileWorkstation(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationStatusInput,
): Promise<unknown> {
	return callWorkstation(env, identity, "wake", input, {
		timeoutMs: DEFAULT_WAKE_TIMEOUT_MS,
	});
}

export async function execWorkstationAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationExecInput,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "exec", input, {
		timeoutMs:
			options.timeoutMs ??
			Math.max(input.timeoutMs ?? 0, DEFAULT_EXEC_REQUEST_TIMEOUT_MS),
		signal: options.signal,
	});
}

export async function releaseWorkstationAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationReleaseInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "release", input, {
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function startWorkstationProcessAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessStartInput,
	options: {
		conversationProvenance?: { conversationId: string; runId: string } | null;
		timeoutMs?: number;
	} = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "process/start", input, {
		conversationProvenance: options.conversationProvenance,
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function startWorkstationDevServer(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: Record<string, unknown>,
): Promise<unknown> {
	return callWorkstation(env, identity, "dev-server", input, {
		timeoutMs: 45_000,
	});
}

export async function readWorkstationProcessAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessStatusInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "process/status", input, {
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function waitWorkstationProcessAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessWaitInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "process/wait", input, {
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function cancelWorkstationProcessAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessCancelInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "process/cancel", input, {
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function operateComputerFiles(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: Record<string, unknown>,
): Promise<unknown> {
	return callWorkstation(env, identity, "files", input);
}
