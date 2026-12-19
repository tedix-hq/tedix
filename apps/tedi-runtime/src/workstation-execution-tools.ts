import type { WorkstationProfileId } from "@tedix/api-contract/schemas/workstation-profile";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	cancelWorkstationProcessAdapter,
	execWorkstationAdapter,
	readWorkstationProcessAdapter,
	startWorkstationProcessAdapter,
	waitWorkstationProcessAdapter,
	type WorkstationEnv,
} from "./workstation";
import type {
	WorkstationExecInput,
	WorkstationIdentity,
	WorkstationProcessCancelInput,
	WorkstationProcessStartInput,
	WorkstationProcessStatusInput,
	WorkstationProcessWaitInput,
} from "./workstation-inputs";

// Per-field tail budgets for sync exec output shown to the model. The only
// other limiter on this path is the generic 24,000-char HEAD truncation of the
// whole serialized tool result (`do.ts`/`llm.ts` `stringifyToolResult`), which
// drops the *tail* — exactly where compiler errors and test failures live —
// and can cut mid-JSON. Budgeting 10k stdout + 6k stderr keeps the combined
// exec payload (~16k of text plus a ~1-2k structural envelope and truncation
// markers) comfortably under that 24k backstop with ~25% headroom for the
// JSON-string escaping of typical shell output, so the backstop never fires on
// exec results and the tail always survives. The backstop remains the final
// guard for pathological escape-heavy output.
const EXEC_STDOUT_TAIL_BUDGET = 10_000;
const EXEC_STDERR_TAIL_BUDGET = 6_000;

function resolveWorkstationProfileId(input: {
	profileId?: WorkstationProfileId;
}): WorkstationProfileId {
	if (input.profileId) return input.profileId;
	return "general";
}

/**
 * Keep the LAST `budget` chars of an exec stream — the tail is where compiler
 * errors, failing assertions, and stack traces live. Prefers whole lines:
 * the leading partial line of the slice is dropped when a line boundary
 * exists, and kept as-is for single-line blobs (e.g. minified JSON) where
 * trimming at `\n` would discard everything. Truncated fields are prefixed
 * with a marker that reports what was kept and how to get the full logs.
 */
function tailTruncateExecText(text: string, budget: number): string {
	if (text.length <= budget) return text;
	let tail = text.slice(text.length - budget);
	const firstNewline = tail.indexOf("\n");
	if (firstNewline !== -1 && firstNewline + 1 < tail.length)
		tail = tail.slice(firstNewline + 1);
	return `[Truncated: showing last ${tail.length} of ${text.length} chars — use the durable workstation job receipt for full logs]\n${tail}`;
}

/**
 * Make a sync exec payload ergonomic for the model: tail-truncate stdout and
 * stderr within their per-field budgets and append text annotations
 * (`[Exit code: N]` on nonzero exit, `[no output]` when both streams are
 * empty). Only the `stdout`/`stderr` text fields change — structured fields
 * (`ok`, `exitCode`, ids) stay untouched for programmatic consumers, and
 * short output passes through byte-identical. Payloads without both stream
 * fields (transport errors, timeouts — which already report their duration
 * via `callWorkstation`) are returned unchanged.
 */
function annotateExecResultForModel(
	record: Record<string, unknown>,
): Record<string, unknown> {
	if (typeof record.stdout !== "string" || typeof record.stderr !== "string")
		return record;
	const annotations: string[] = [];
	if (record.stdout === "" && record.stderr === "")
		annotations.push("[no output]");
	if (typeof record.exitCode === "number" && record.exitCode !== 0)
		annotations.push(`[Exit code: ${record.exitCode}]`);
	const stdout = [
		tailTruncateExecText(record.stdout, EXEC_STDOUT_TAIL_BUDGET),
		...annotations,
	]
		.filter((part) => part !== "")
		.join("\n");
	const stderr = tailTruncateExecText(record.stderr, EXEC_STDERR_TAIL_BUDGET);
	return { ...record, stderr, stdout };
}

export async function execWorkstation(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationExecInput,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<unknown> {
	const profileId = resolveWorkstationProfileId(input);
	const payload = await execWorkstationAdapter(
		env,
		identity,
		{
			command: input.command,
			cwd: input.cwd,
			kernelRunId: input.kernelRunId,
			leaseId: input.leaseId,
			operationLock: input.operationLock,
			participantId: input.participantId,
			sessionId: input.sessionId,
			sessionKind: input.sessionKind,
			timeoutMs: input.timeoutMs,
			traceBundleId: input.traceBundleId,
			traceId: input.traceId,
			workItemId: input.workItemId,
			workstationId: input.workstationId,
		},
		options,
	);
	const record = asRecord(payload) ?? {};
	return {
		...annotateExecResultForModel(record),
		profileId,
	};
}

export async function startWorkstationProcess(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessStartInput,
	options: {
		conversationProvenance?: { conversationId: string; runId: string } | null;
		timeoutMs?: number;
	} = {},
): Promise<unknown> {
	const profileId = resolveWorkstationProfileId(input);
	const payload = await startWorkstationProcessAdapter(
		env,
		identity,
		{
			command: input.command,
			cwd: input.cwd,
			kind: input.kind,
			kernelRunId: input.kernelRunId,
			leaseId: input.leaseId,
			operationLock: input.operationLock,
			participantId: input.participantId,
			processId: input.processId,
			sessionId: input.sessionId,
			sessionKind: input.sessionKind,
			timeoutMs: input.timeoutMs,
			traceBundleId: input.traceBundleId,
			traceId: input.traceId,
			workItemId: input.workItemId,
			workstationId: input.workstationId,
		},
		options,
	);
	const record = asRecord(payload) ?? {};
	return {
		...record,
		profileId,
	};
}

export async function readWorkstationProcess(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessStatusInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	const profileId = resolveWorkstationProfileId(input);
	const payload = await readWorkstationProcessAdapter(
		env,
		identity,
		{
			kernelRunId: input.kernelRunId,
			leaseId: input.leaseId,
			participantId: input.participantId,
			processId: input.processId,
			sessionId: input.sessionId,
			sessionKind: input.sessionKind,
			tailBytes: input.tailBytes,
			traceBundleId: input.traceBundleId,
			traceId: input.traceId,
			workItemId: input.workItemId,
			workstationId: input.workstationId,
		},
		options,
	);
	const record = asRecord(payload) ?? {};
	return {
		...record,
		profileId,
	};
}

export async function waitWorkstationProcess(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessWaitInput,
): Promise<unknown> {
	const profileId = resolveWorkstationProfileId(input);
	const payload = await waitWorkstationProcessAdapter(env, identity, input, {
		timeoutMs: input.timeoutMs + 5_000,
	});
	return { ...asRecord(payload), profileId };
}

export async function cancelWorkstationProcess(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessCancelInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	const profileId = resolveWorkstationProfileId(input);
	const payload = await cancelWorkstationProcessAdapter(
		env,
		identity,
		{
			kernelRunId: input.kernelRunId,
			leaseId: input.leaseId,
			participantId: input.participantId,
			processId: input.processId,
			sessionId: input.sessionId,
			sessionKind: input.sessionKind,
			traceBundleId: input.traceBundleId,
			traceId: input.traceId,
			workItemId: input.workItemId,
			workstationId: input.workstationId,
		},
		options,
	);
	const record = asRecord(payload) ?? {};
	return {
		...record,
		profileId,
	};
}
