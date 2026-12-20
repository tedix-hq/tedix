import { coreQueryDb } from "@tedix/db/core-store/scope";
import { type ToolSet } from "ai";
import type { ComputerWorkspaceScope } from "./computer-workspace-scope";
import type { AgentTediDO } from "./do";
import { createDurableCodemodeTools } from "./durable-codemode-tools";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import { createPoppyAgentAiTools } from "./poppy-agent-tools";
import {
	codemodeApprovalAuthority,
	initializeMcpRuntime,
} from "./runtime-tool-authority-helpers";
import { createWebSearchAiTools } from "./web-search-tool";
import { createWorkApprovalAiTools as workAiTools } from "./work-approval-tools";

type ActiveTurnBinding = NonNullable<AgentTediDO["activeTurnBinding"]>;

export interface RuntimeToolAuthorityHost {
	mcpRuntime: AgentTediDO["mcpRuntime"];
	mcpRuntimeInit: AgentTediDO["mcpRuntimeInit"];
	state: AgentTediDO["state"];
	env: AgentTediDO["env"];
	publishRuntimeObservation: AgentTediDO["publishRuntimeObservation"];
	computerWorkspace: AgentTediDO["computerWorkspace"];
	getMcpRuntime: AgentTediDO["getMcpRuntime"];
	computerEnvironment: AgentTediDO["computerEnvironment"];
	computerCodeRouting: AgentTediDO["computerCodeRouting"];
	ctx: AgentTediDO["ctx"];
	eventOutbox: AgentTediDO["eventOutbox"];
	getDurableCodemodeRuntime: AgentTediDO["getDurableCodemodeRuntime"];
	proposeCodemodeExecuteApproval: AgentTediDO["proposeCodemodeExecuteApproval"];
	recordDurableCodemodeResult: AgentTediDO["recordDurableCodemodeResult"];
	scheduleCodemodeApprovalRepair: AgentTediDO["scheduleCodemodeApprovalRepair"];
	activeTurnBinding: AgentTediDO["activeTurnBinding"];
	schedule: AgentTediDO["schedule"];
	resolveIdentityFromD1: AgentTediDO["resolveIdentityFromD1"];
	getSqlRunner: AgentTediDO["getSqlRunner"];
	getBrowserSession: AgentTediDO["getBrowserSession"];
	browserHostnamePolicies: AgentTediDO["browserHostnamePolicies"];
	enforceBrowserTakeoverGate: AgentTediDO["enforceBrowserTakeoverGate"];
	recordBrowserEgressDenial: AgentTediDO["recordBrowserEgressDenial"];
	getBrowserBudgetStore: AgentTediDO["getBrowserBudgetStore"];
	tediBrowser: AgentTediDO["tediBrowser"];
	requestBrowserTakeover: AgentTediDO["requestBrowserTakeover"];
	browserTakeoverStatus: AgentTediDO["browserTakeoverStatus"];
	browserSession: AgentTediDO["browserSession"];
	resolveTurnTelemetry: AgentTediDO["resolveTurnTelemetry"];
	ensureIdentity: AgentTediDO["ensureIdentity"];
	runDurableCode: AgentTediDO["runDurableCode"];
	searchDurableCode: AgentTediDO["searchDurableCode"];
	describeDurableCode: AgentTediDO["describeDurableCode"];
	getDurableCodeExecution: AgentTediDO["getDurableCodeExecution"];
	listDurableCodeExecutions: AgentTediDO["listDurableCodeExecutions"];
	workspaceAiTools: AgentTediDO["workspaceAiTools"];
	browserAiTools: AgentTediDO["browserAiTools"];
	skillReadTool: AgentTediDO["skillReadTool"];
	durableCodemodeAiTools: AgentTediDO["durableCodemodeAiTools"];
	getPlatformClient: AgentTediDO["getPlatformClient"];
	cronAiTool: AgentTediDO["cronAiTool"];
	workstationAiTool: AgentTediDO["workstationAiTool"];
	objectStoreAiTools: AgentTediDO["objectStoreAiTools"];
	r2SqlAiTool: AgentTediDO["r2SqlAiTool"];
}

export const runtimeToolAuthority = {
	async getMcpRuntime(
		this: RuntimeToolAuthorityHost,
		skipInitialSync = false,
	): Promise<AgentMcpRuntime | null> {
		if (this.mcpRuntime) return this.mcpRuntime;
		if (this.mcpRuntimeInit) return this.mcpRuntimeInit;
		const { tediId, orgId } = this.state;
		if (!tediId) return null;
		const init = initializeMcpRuntime(this, tediId, orgId, skipInitialSync);
		this.mcpRuntimeInit = init;
		try {
			const runtime = await init;
			if (this.mcpRuntimeInit === init) this.mcpRuntime = runtime;
			return runtime;
		} finally {
			if (this.mcpRuntimeInit === init) this.mcpRuntimeInit = null;
		}
	},
	...codemodeApprovalAuthority,
	durableCodemodeAiTools(
		this: RuntimeToolAuthorityHost,
		scope: ComputerWorkspaceScope,
		binding: ActiveTurnBinding | null,
	): ToolSet {
		return createDurableCodemodeTools({
			run: (input) => this.runDurableCode(input, scope, binding),
			search: (query) => this.searchDurableCode(query, scope),
			describe: (target) => this.describeDurableCode(target, scope),
			getExecution: (executionId) =>
				this.getDurableCodeExecution(executionId, scope),
			listExecutions: (limit) => this.listDurableCodeExecutions(limit, scope),
		});
	},
	getTools(
		this: RuntimeToolAuthorityHost,
		scope: ComputerWorkspaceScope | null = null,
		binding: ActiveTurnBinding | null = null,
	): ToolSet {
		// Server-resolved tools only — the isolate exposes NO client-resolved
		// tools (ask_user / display_ui / browser clientTools). Before adding any,
		// add a native parallel-client-tool canary test before enabling the
		// 60s "fire-through" + spurious human-tool repair on PARALLEL client tools
		// The SDK permits client-side tools; without a Tedix-side guard that
		// timeout-based repair could silently regress here.
		//
		// One narrow exception lives outside this set: an embedded widget turn
		// may offer the host page's own tools for that turn only. They are
		// server-defined relays, not SDK client tools: `page-tool-broker.ts`
		// runs them one at a time per turn with per-call ids, bounded waits and
		// fenced results; `page-tool-broker.test.ts` is the parallel-call canary.
		//
		// Generic fetch tools are deliberately not wired.
		// Public `fetch_url` bypasses the MCP capability gate and egress audit model.
		// `fetch_api` binding for API_SERVICE is not useful here — oRPC is POST-based
		// and createFetchTools is GET-only. Wire inside this method (it runs per
		// turn) when per-tedi profile `fetchAllowlist` support lands.
		return {
			...(scope ? this.workspaceAiTools(scope, binding) : {}),
			...this.browserAiTools(scope, binding),
			...this.skillReadTool(binding),
			...(scope ? this.durableCodemodeAiTools(scope, binding) : {}),
			...workAiTools(() => this.getPlatformClient()),
			...this.cronAiTool(binding?.sessionKey),
			...(scope ? this.workstationAiTool(scope, binding) : {}),
			...this.objectStoreAiTools(binding),
			...this.r2SqlAiTool(),
			...createWebSearchAiTools({
				ai: this.env.AI,
				organizationWebSearch: this.state.organizationWebSearch,
				toolPolicy: this.state.toolPolicy,
				runId: binding?.runId,
				getPlatform: () => this.getPlatformClient(),
			}),
			...createPoppyAgentAiTools({
				enabled: this.state.poppyAgentEnabled,
				db: coreQueryDb(this.env),
				masterKey: this.env.SECRETS_MASTER_KEY,
				apiBaseUrl: this.env.API_URL,
				tediId: this.state.tediId,
				slug: this.state.slug,
			}),
		};
	},
};
