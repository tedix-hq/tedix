import { AgentTediDORepositoryMethods } from "./do-host-repository";
import { runtimeBrowserAuthority } from "./runtime-browser-authority";
import { runtimeBrowserSession } from "./runtime-browser-session";
import { runtimeBrowserTakeover } from "./runtime-browser-takeover";
import { runtimeToolAuthority } from "./runtime-tool-authority";
import { runtimeDurableCode } from "./runtime-durable-code";
import type { ToolSet } from "ai";
import type { TediBrowserSession } from "./browser-session";
import type { ComputerWorkspaceScope } from "./computer-workspace-scope";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import type { ActiveTurnBinding } from "./runtime-state";

/** DO delegates for browser tools, MCP and Code Mode. */
export abstract class AgentTediDOToolMethods extends AgentTediDORepositoryMethods {
	/**
	 * Bridge a parked codemode `execute` to the kernel approval ledger: create a
	 * HIGH-risk tediApprovalRequests card via apps/api (service binding). Returns
	 * the approval id, or null when the bridge is unavailable (fail-soft — the row
	 * stays parked; an operator can still authorize the session out-of-band).
	 */
	protected async proposeCodemodeExecuteApproval(
		input: Parameters<
			typeof runtimeToolAuthority.proposeCodemodeExecuteApproval
		>[0],
	) {
		return runtimeToolAuthority.proposeCodemodeExecuteApproval.call(
			this.toolAuthorityHost(),
			input,
		);
	}

	protected async scheduleCodemodeApprovalRepair(
		input: Parameters<
			typeof runtimeToolAuthority.scheduleCodemodeApprovalRepair
		>[0],
	) {
		return runtimeToolAuthority.scheduleCodemodeApprovalRepair.call(
			this.toolAuthorityHost(),
			input,
		);
	}

	/**
	 * Drain resolved codemode `execute` approvals at the start of each turn.
	 * `approved` → authorize one replay of the exact parked code hash so the
	 * model's re-issued `execute` can run inline; `rejected`/`cancelled`/`expired`
	 * → abandon the row. Fail-soft — never throws out of beforeTurn. The parked
	 * code is NOT re-run.
	 */
	protected async drainPendingCodemodeExecutions(): Promise<void> {
		return runtimeToolAuthority.drainPendingCodemodeExecutions.call(
			this.toolAuthorityHost(),
		);
	}

	protected browserAiTools(
		scope: ComputerWorkspaceScope | null,
		binding: ActiveTurnBinding | null,
	): ToolSet {
		return runtimeBrowserAuthority.browserAiTools.call(
			this.toolAuthorityHost(),
			scope,
			binding,
		);
	}

	protected browserHostnamePolicies() {
		return runtimeBrowserSession.browserHostnamePolicies.call(
			this.toolAuthorityHost(),
		);
	}

	protected getBrowserSession(): TediBrowserSession {
		return runtimeBrowserSession.getBrowserSession.call(
			this.toolAuthorityHost(),
		);
	}

	protected async requestBrowserTakeover(
		input: Parameters<typeof runtimeBrowserTakeover.requestBrowserTakeover>[0],
		binding: ActiveTurnBinding | null,
	) {
		return runtimeBrowserTakeover.requestBrowserTakeover.call(
			this.toolAuthorityHost(),
			input,
			binding,
		);
	}

	protected async browserTakeoverStatus(
		approvalRequestId: string,
		limit: number,
		viewer?: "operator",
	): Promise<unknown> {
		return runtimeBrowserTakeover.browserTakeoverStatus.call(
			this.toolAuthorityHost(),
			approvalRequestId,
			limit,
			viewer,
		);
	}

	protected async browserLoginSession(
		action: "status" | "end",
	): Promise<unknown> {
		return runtimeBrowserSession.browserLoginSession.call(
			this.toolAuthorityHost(),
			action,
		);
	}

	protected async enforceBrowserTakeoverGate(toolName: string): Promise<void> {
		return runtimeBrowserTakeover.enforceBrowserTakeoverGate.call(
			this.toolAuthorityHost(),
			toolName,
		);
	}

	protected async recordBrowserEgressDenial(
		toolName: string,
		decision: Parameters<
			typeof runtimeBrowserAuthority.recordBrowserEgressDenial
		>[1],
		binding: ActiveTurnBinding | null,
	) {
		return runtimeBrowserAuthority.recordBrowserEgressDenial.call(
			this.toolAuthorityHost(),
			toolName,
			decision,
			binding,
		);
	}

	protected async getMcpRuntime(
		skipInitialSync = false,
	): Promise<AgentMcpRuntime | null> {
		return runtimeToolAuthority.getMcpRuntime.call(
			this.toolAuthorityHost(),
			skipInitialSync,
		);
	}

	protected async getDurableCodemodeRuntime(
		...args: Parameters<typeof runtimeDurableCode.getDurableCodemodeRuntime>
	) {
		return runtimeDurableCode.getDurableCodemodeRuntime.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async recordDurableCodemodeResult(
		...args: Parameters<typeof runtimeDurableCode.recordDurableCodemodeResult>
	) {
		return runtimeDurableCode.recordDurableCodemodeResult.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async runDurableCode(
		...args: Parameters<typeof runtimeDurableCode.runDurableCode>
	) {
		return runtimeDurableCode.runDurableCode.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async searchDurableCode(
		...args: Parameters<typeof runtimeDurableCode.searchDurableCode>
	) {
		return runtimeDurableCode.searchDurableCode.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async describeDurableCode(
		...args: Parameters<typeof runtimeDurableCode.describeDurableCode>
	) {
		return runtimeDurableCode.describeDurableCode.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async getDurableCodeExecution(
		...args: Parameters<typeof runtimeDurableCode.getDurableCodeExecution>
	) {
		return runtimeDurableCode.getDurableCodeExecution.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async listDurableCodeExecutions(
		...args: Parameters<typeof runtimeDurableCode.listDurableCodeExecutions>
	) {
		return runtimeDurableCode.listDurableCodeExecutions.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async approveDurableCodeExecution(
		...args: Parameters<typeof runtimeDurableCode.approveDurableCodeExecution>
	) {
		return runtimeDurableCode.approveDurableCodeExecution.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async rejectDurableCodeExecution(
		...args: Parameters<typeof runtimeDurableCode.rejectDurableCodeExecution>
	) {
		return runtimeDurableCode.rejectDurableCodeExecution.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected async rollbackDurableCodeExecution(
		...args: Parameters<typeof runtimeDurableCode.rollbackDurableCodeExecution>
	) {
		return runtimeDurableCode.rollbackDurableCodeExecution.call(
			this.toolAuthorityHost(),
			...args,
		);
	}

	protected durableCodemodeAiTools(
		scope: ComputerWorkspaceScope,
		binding: ActiveTurnBinding | null,
	): ToolSet {
		return runtimeToolAuthority.durableCodemodeAiTools.call(
			this.toolAuthorityHost(),
			scope,
			binding,
		);
	}
}
