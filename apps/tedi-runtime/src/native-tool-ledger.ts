/**
 * Ledger bracket for NATIVE tool calls — Computer/workstation (`exec`,
 * `read_execution`, `open_computer`, file tools), artifact, browser, object
 * store, cron, work and skill tools. These tools are plain AI SDK `execute`
 * closures, so nothing recorded them: only `tedix_mcp_*` calls reach
 * `TedixMcpRuntime.executeTool` (packages/mcp-client-core), which is the one
 * place that used to emit `tool.started` / `tool.completed` / `tool.failed`.
 * A supervisor reading a run therefore saw twenty `exec` calls only as
 * `artifact.created` rows and `step.completed` tool-name lists, never the
 * command that ran.
 *
 * Same event kinds, same ledger, same durable-first outbox. Payloads are
 * bounded and pass through the shared redaction (`redactValue`/`scrubText`),
 * and the completed row carries `resultPreview`, deliberately NOT `result`:
 * the kernel reconstructs a delegated child's answer from `tool.completed`
 * `data ?? result` (apps/api/src/rpc/routers/kernel/child-run-reads.ts), and a
 * shell transcript must never stand in for the child's answer.
 *
 * A row is keyed by the model's own tool-call id, never by a per-instance call
 * counter: the ledger drops a re-issued event id on conflict, so a counter that
 * restarts with its Durable Object silently loses every remaining call in the
 * run. `ledger-sequence.ts` records the turn that cost us.
 */

import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { scrubText } from "@tedix/context-core/trace-safety";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { LedgerSequence } from "@tedix/mcp-client-core/ledger-sequence";
import {
	boundedRedactedValue,
	executionOutcome,
	isMcpRuntimeLedgeredTool,
	MAX_RESULT_PREVIEW_CHARS,
	nativeExecutionResultPreview,
	nativeToolCallKey,
	nativeToolOutcome,
	producedArtifactIds,
} from "./native-tool-ledger-preview";

export {
	boundedRedactedValue,
	isMcpRuntimeLedgeredTool,
	nativeExecutionResultPreview,
	nativeToolCallKey,
	nativeToolOutcome,
} from "./native-tool-ledger-preview";

export const NATIVE_TOOL_SURFACE = "native_tool";
const MAX_ARGUMENT_CHARS = 768;

export interface NativeToolLedgerContext {
	tediId: string;
	runId: string;
	conversationId: string;
}

/** One bracketed native tool call. The model's call id is its ledger identity. */
export interface NativeToolCall {
	name: string;
	/** Provider-generated tool-call id, unique for the lifetime of the run. */
	callId: string;
	args: unknown;
}

export type NativeToolIdentity = Pick<NativeToolCall, "name" | "callId">;

export class NativeToolHookCalls {
	private readonly pending = new Map<
		string,
		{ context: NativeToolLedgerContext; call: NativeToolIdentity }
	>();

	private key(runId: string, callId: string): string {
		return `${runId}\u0000${callId}`;
	}

	begin(context: NativeToolLedgerContext, call: NativeToolCall): void {
		this.pending.set(this.key(context.runId, call.callId), {
			context,
			call: { name: call.name, callId: call.callId },
		});
	}

	take(
		runId: string,
		callId: string,
	): { context: NativeToolLedgerContext; call: NativeToolIdentity } | null {
		const key = this.key(runId, callId);
		const call = this.pending.get(key) ?? null;
		this.pending.delete(key);
		return call;
	}

	clearRun(runId: string): void {
		for (const [key, call] of this.pending)
			if (call.context.runId === runId) this.pending.delete(key);
	}
}

export class NativeToolLedger {
	private readonly sequence = new LedgerSequence();

	constructor(
		private readonly publish: (event: TediRuntimeEvent) => Promise<void>,
	) {}

	private async emit(
		context: NativeToolLedgerContext,
		kind: "tool.started" | "tool.completed" | "tool.failed",
		callKey: string,
		payload: Record<string, unknown>,
	): Promise<void> {
		const suffix = kind.slice("tool.".length);
		try {
			await this.publish({
				id: `${context.runId}:native-tool.${callKey}.${suffix}`,
				tediId: context.tediId,
				kind,
				conversationId: context.conversationId,
				runId: context.runId,
				sequence: this.sequence.next(),
				payload: { surface: NATIVE_TOOL_SURFACE, ...payload },
				// Same envelope as the MCP emitter: the trace joins through the
				// platform client's bound episode trace, not a per-event field.
				runtime: { backend: "cloudflare-agents" },
				createdAt: new Date().toISOString(),
			});
		} catch (error) {
			console.warn(
				`[native-tool-ledger] ${kind} publish failed (run=${context.runId} tool=${String(payload.name)})`,
				{ exception: exceptionTopology(error) },
			);
		}
	}

	async started(
		context: NativeToolLedgerContext | null,
		call: NativeToolCall,
		callKey = nativeToolCallKey(call.callId),
	): Promise<boolean> {
		if (!context || isMcpRuntimeLedgeredTool(call.name)) return false;
		await this.emit(context, "tool.started", callKey, {
			name: call.name,
			arguments: boundedRedactedValue(call.args, MAX_ARGUMENT_CHARS),
		});
		return true;
	}

	async completed(
		context: NativeToolLedgerContext,
		call: NativeToolIdentity,
		result: unknown,
		latencyMs: number,
		callKey = nativeToolCallKey(call.callId),
	): Promise<void> {
		const artifactIds = producedArtifactIds(call.name, result);
		const execution = ["exec", "read_execution", "cancel_execution"].includes(
			call.name,
		);
		await this.emit(context, "tool.completed", callKey, {
			name: call.name,
			...(execution ? executionOutcome(result) : nativeToolOutcome(result)),
			latencyMs,
			...(artifactIds.length ? { producedArtifactIds: artifactIds } : {}),
			resultPreview: execution
				? nativeExecutionResultPreview(result)
				: boundedRedactedValue(result, MAX_RESULT_PREVIEW_CHARS),
		});
	}

	async failed(
		context: NativeToolLedgerContext,
		call: NativeToolIdentity,
		error: unknown,
		latencyMs: number,
		callKey = nativeToolCallKey(call.callId),
	): Promise<void> {
		await this.emit(context, "tool.failed", callKey, {
			name: call.name,
			error: scrubText(
				error instanceof Error ? error.message : String(error),
			).slice(0, MAX_RESULT_PREVIEW_CHARS),
			latencyMs,
		});
	}

	/**
	 * Bracket one native tool call. `tool.started` carries the tool name and
	 * bounded redacted arguments; `tool.completed` the outcome (`ok`, exit
	 * code, execution id), latency and a bounded result preview; a thrown
	 * error becomes `tool.failed` and is rethrown unchanged. A missing context
	 * (no turn identity) runs the tool without recording.
	 *
	 * `call.callId` is the model's own tool-call id: unique wherever the run
	 * executes, which is the point — it keys the row across a Durable Object
	 * restart that no in-memory counter survives.
	 */
	async observe<T>(
		context: NativeToolLedgerContext | null,
		call: NativeToolCall,
		run: () => Promise<T>,
	): Promise<T> {
		if (!context || isMcpRuntimeLedgeredTool(call.name)) return run();
		const callKey = nativeToolCallKey(call.callId);
		await this.started(context, call, callKey);
		const startedAt = Date.now();
		try {
			const result = await run();
			await this.completed(
				context,
				call,
				result,
				Date.now() - startedAt,
				callKey,
			);
			return result;
		} catch (error) {
			await this.failed(context, call, error, Date.now() - startedAt, callKey);
			throw error;
		}
	}
}
