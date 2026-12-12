import { type ProxyToolOutput } from "@cloudflare/codemode";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { hashCode } from "./cm-execution-store";
import { type ComputerCodeBinding } from "./computer-codemode-routing";
import { computerEnvironmentWorkspace } from "./computer-environment-tools";
import { type ComputerWorkspaceScope } from "./computer-workspace-scope";
import type { AgentTediDO } from "./do";
import { createTediDurableCodemode } from "./durable-codemode";
import {
	buildDurableCodemodeEvents,
	publishDurableCodemodeEvents,
} from "./durable-codemode-events";
import {
	durableCodeCorrelationKey,
	type DurableCodeRunCorrelation,
} from "./durable-codemode-lifecycle";
import { validateDurableCodeSource } from "./durable-codemode-policy";
import {
	projectDurableCodemodeExecution,
	projectDurableCodemodeOutput,
} from "./durable-codemode-projection";
import { type RecoverableCodemodeRuntimeHandle } from "./durable-codemode-recovery";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import type { RuntimeToolAuthorityHost } from "./runtime-tool-authority";

type ActiveTurnBinding = NonNullable<AgentTediDO["activeTurnBinding"]>;
async function durableExecutionStatus(
	runtime: RecoverableCodemodeRuntimeHandle,
	executionId: string,
) {
	const executions = await runtime.executions();
	return executions.find((item) => item.id === executionId)?.status ?? null;
}

export const runtimeDurableCode = {
	async getDurableCodemodeRuntime(
		this: RuntimeToolAuthorityHost,
		scope: ComputerCodeBinding,
	): Promise<RecoverableCodemodeRuntimeHandle> {
		const computer = this.computerWorkspace(scope);
		if (!this.env.LOADER)
			throw new Error("LOADER binding unavailable for durable Code Mode");
		const mcpRuntime = await this.getMcpRuntime();
		if (!mcpRuntime)
			throw new Error("MCP runtime unavailable for durable Code Mode");
		const environment = this.computerEnvironment(scope, null);
		const selected = Object.hasOwn(scope, "environment")
			? scope.environment
			: await environment.selected();
		await this.computerCodeRouting.register(
			`${computer.id}:${selected?.leaseId ?? "scratch"}`,
			{ ...scope, environment: selected ?? null },
		);
		const runtime = createTediDurableCodemode({
			ctx: this.ctx,
			env: this.env,
			loader: this.env.LOADER,
			mcpRuntime,
			workspace: computerEnvironmentWorkspace(
				computer.workspace,
				environment,
				selected ?? null,
			),
			name: `computer-${computer.id}:${selected?.leaseId ?? "scratch"}`,
		});
		return runtime;
	},
	async recordDurableCodemodeResult(
		this: RuntimeToolAuthorityHost,
		input: {
			action: "run" | "approve" | "reject" | "rollback";
			executionId: string;
			result: unknown;
			status?: string;
		},
	): Promise<void> {
		const tediId = this.state.tediId;
		if (!tediId) return;
		const createdAt = new Date().toISOString();
		try {
			const correlation = await this.ctx.storage.get<DurableCodeRunCorrelation>(
				durableCodeCorrelationKey(input.executionId),
			);
			const scope = await this.computerCodeRouting.resolve(input.executionId);
			const binding = correlation;
			const runId =
				binding?.runId ?? `${tediId}:durable-code:${input.executionId}`;
			const conversationId =
				binding?.conversationId ??
				buildTediConversationId({
					tediRef: this.state.slug || tediId,
					sessionKey:
						scope.kind === "conversation"
							? scope.key
							: `computer-${scope.kind}-${scope.key}`,
				});
			await publishDurableCodemodeEvents(
				this.eventOutbox,
				buildDurableCodemodeEvents(input, {
					tediId,
					runId,
					conversationId,
					homeRunId: correlation?.homeRunId,
					createdAt,
				}),
			);
		} catch (error) {
			logTediRuntimeFailure(
				"tedi.codemode.event_projection_failed",
				error,
				"error",
			);
		}
	},
	async runDurableCode(
		this: RuntimeToolAuthorityHost,
		input: {
			code: string;
		},
		scope: ComputerWorkspaceScope,
		binding: ActiveTurnBinding | null,
	): Promise<ProxyToolOutput> {
		const validation = validateDurableCodeSource(input.code);
		if (!validation.ok) {
			return {
				status: "error",
				executionId: "",
				error: validation.error ?? "Invalid durable Code Mode source",
			};
		}
		const boundScope = {
			...scope,
			environment:
				(await this.computerEnvironment(scope, null).selected()) ?? null,
		};
		const runtime = await this.getDurableCodemodeRuntime(boundScope);
		const result = await runtime.execute({ code: input.code });
		if (result.executionId)
			await this.computerCodeRouting.record(result.executionId, boundScope);
		let correlation: DurableCodeRunCorrelation | null = null;
		if (binding && result.executionId) {
			const codeHash = await hashCode(input.code);
			correlation = {
				codeHash,
				conversationId: binding.conversationId,
				runId: binding.runId,
				sessionKey: binding.sessionKey ?? scope.key,
				...(binding.homeRunId ? { homeRunId: binding.homeRunId } : {}),
				...(binding.workItemId ? { workItemId: binding.workItemId } : {}),
			};
			await this.ctx.storage.put<DurableCodeRunCorrelation>(
				durableCodeCorrelationKey(result.executionId),
				correlation,
			);
		}
		if (
			result.status === "paused" &&
			correlation?.homeRunId &&
			result.pending[0]
		) {
			const pending = result.pending[0];
			const approvalRequestId =
				correlation.approvalPendingSeq === pending.seq &&
				correlation.approvalRequestId
					? correlation.approvalRequestId
					: crypto.randomUUID();
			correlation = {
				...correlation,
				approvalPendingSeq: pending.seq,
				approvalRequestId,
			};
			// Persist the stable card id BEFORE the network bridge. A response-loss
			// retry therefore reuses the same canonical approval instead of creating a
			// duplicate card.
			await this.ctx.storage.put<DurableCodeRunCorrelation>(
				durableCodeCorrelationKey(result.executionId),
				correlation,
			);
			const bridgedApprovalRequestId =
				await this.proposeCodemodeExecuteApproval({
					approvalRequestId,
					executionId: result.executionId,
					sessionKey: correlation.sessionKey,
					codeHash: correlation.codeHash ?? (await hashCode(input.code)),
					conversationId: correlation.conversationId,
					executionMode: "durable_call",
					homeRunId: correlation.homeRunId,
					childRunId: correlation.runId,
					pendingSeq: pending.seq,
					connector: pending.connector,
					method: pending.method,
				});
			if (bridgedApprovalRequestId) {
				correlation = {
					...correlation,
					approvalRequestId: bridgedApprovalRequestId,
				};
				await this.ctx.storage.put<DurableCodeRunCorrelation>(
					durableCodeCorrelationKey(result.executionId),
					correlation,
				);
			}
		}
		const projectedResult = projectDurableCodemodeOutput(result);
		await this.recordDurableCodemodeResult({
			action: "run",
			executionId: result.executionId,
			result: projectedResult,
			status: result.status,
		});
		return projectedResult;
	},
	async searchDurableCode(
		this: RuntimeToolAuthorityHost,
		query: string,
		scope: ComputerWorkspaceScope,
	): Promise<unknown> {
		return (await this.getDurableCodemodeRuntime(scope)).search(query);
	},
	async describeDurableCode(
		this: RuntimeToolAuthorityHost,
		target: string,
		scope: ComputerWorkspaceScope,
	): Promise<unknown> {
		return (await this.getDurableCodemodeRuntime(scope)).describe(target);
	},
	async getDurableCodeExecution(
		this: RuntimeToolAuthorityHost,
		executionId: string,
		expectedScope?: ComputerWorkspaceScope,
	): Promise<unknown> {
		const scope = await this.computerCodeRouting.resolve(executionId);
		if (
			expectedScope &&
			(expectedScope.kind !== scope.kind || expectedScope.key !== scope.key)
		)
			throw new Error("Execution belongs to another Computer workspace");
		const executions = await (
			await this.getDurableCodemodeRuntime(scope)
		).executions();
		const execution = executions.find((item) => item.id === executionId);
		return (
			(execution ? projectDurableCodemodeExecution(execution) : null) ?? {
				ok: false,
				error: "execution_not_found",
				execution_id: executionId,
			}
		);
	},
	async listDurableCodeExecutions(
		this: RuntimeToolAuthorityHost,
		limit: number,
		scope: ComputerWorkspaceScope,
	): Promise<unknown[]> {
		const executions = await (
			await this.getDurableCodemodeRuntime(scope)
		).executions(limit);
		return executions.map(projectDurableCodemodeExecution);
	},
	async approveDurableCodeExecution(
		this: RuntimeToolAuthorityHost,
		executionId: string,
	): Promise<ProxyToolOutput> {
		const result = await (
			await this.getDurableCodemodeRuntime(
				await this.computerCodeRouting.resolve(executionId),
			)
		).approve({
			executionId,
		});
		let correlation = await this.ctx.storage.get<DurableCodeRunCorrelation>(
			durableCodeCorrelationKey(executionId),
		);
		if (
			result.status === "paused" &&
			correlation?.homeRunId &&
			correlation.codeHash &&
			result.pending[0]
		) {
			const pending = result.pending[0];
			const codeHash = correlation.codeHash;
			const approvalRequestId =
				correlation.approvalPendingSeq === pending.seq &&
				correlation.approvalRequestId
					? correlation.approvalRequestId
					: crypto.randomUUID();
			correlation = {
				...correlation,
				approvalPendingSeq: pending.seq,
				approvalRequestId,
			};
			await this.ctx.storage.put<DurableCodeRunCorrelation>(
				durableCodeCorrelationKey(executionId),
				correlation,
			);
			const bridgedApprovalRequestId =
				await this.proposeCodemodeExecuteApproval({
					approvalRequestId,
					executionId,
					sessionKey: correlation.sessionKey,
					codeHash,
					conversationId: correlation.conversationId,
					executionMode: "durable_call",
					homeRunId: correlation.homeRunId,
					childRunId: correlation.runId,
					pendingSeq: pending.seq,
					connector: pending.connector,
					method: pending.method,
				});
			if (bridgedApprovalRequestId) {
				await this.ctx.storage.put<DurableCodeRunCorrelation>(
					durableCodeCorrelationKey(executionId),
					{
						...correlation,
						approvalRequestId: bridgedApprovalRequestId,
					},
				);
			}
		}
		const projectedResult = projectDurableCodemodeOutput(result);
		await this.recordDurableCodemodeResult({
			action: "approve",
			executionId,
			result: projectedResult,
			status: result.status,
		});
		return projectedResult;
	},
	async rejectDurableCodeExecution(
		this: RuntimeToolAuthorityHost,
		executionId: string,
		seq: number,
	): Promise<{ ok: boolean; execution_id: string; seq: number }> {
		const runtime = await this.getDurableCodemodeRuntime(
			await this.computerCodeRouting.resolve(executionId),
		);
		// Only a paused run has an actionable approval. A stale pending entry on a
		// finished run must not rewrite its outcome as rejected.
		const ok =
			(await durableExecutionStatus(runtime, executionId)) === "paused" &&
			(await runtime.reject({ executionId, seq }));
		const result = { ok, execution_id: executionId, seq };
		await this.recordDurableCodemodeResult({
			action: "reject",
			executionId,
			result,
			status: ok ? "rejected" : "unchanged",
		});
		return result;
	},
	async rollbackDurableCodeExecution(
		this: RuntimeToolAuthorityHost,
		executionId: string,
	): Promise<{ ok: true; execution_id: string }> {
		const runtime = await this.getDurableCodemodeRuntime(
			await this.computerCodeRouting.resolve(executionId),
		);
		const status = await durableExecutionStatus(runtime, executionId);
		if (!status)
			throw new Error(
				"Cannot roll back durable Code Mode execution: execution_not_found",
			);
		// Reverting under a live run would let its pending approval resume, or an
		// in-flight pass complete over the rollback.
		if (status === "paused" || status === "running")
			throw new Error(
				`Cannot roll back a durable Code Mode execution that is still ${status}; reject it or let it finish first.`,
			);
		await runtime.rollback({ executionId });
		const result = { ok: true as const, execution_id: executionId };
		await this.recordDurableCodemodeResult({
			action: "rollback",
			executionId,
			result,
			status: "rolled_back",
		});
		return result;
	},
};
