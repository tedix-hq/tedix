import { coreQueryDb } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import { CODEMODE_EXECUTE_WRITE_KIND } from "@tedix/api-contract/schemas/codemode-execute-write";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { getTediRuntimeApproval } from "@tedix/db/queries/tedi-runtime-bootstrap";
import { type ToolSet } from "ai";
import { CmSessionGate } from "./cm-execution-gate";
import { CmExecutionStore } from "./cm-execution-store";
import type { ComputerWorkspaceScope } from "./computer-workspace-scope";
import type { AgentTediDO } from "./do";
import {
	durableCodeCorrelationKey,
	type DurableCodeRunCorrelation,
} from "./durable-codemode-lifecycle";
import { createDurableCodemodeTools } from "./durable-codemode-tools";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import { COLD_MCP_SYNC_TIMEOUT_MS, identityValue } from "./facet-turn-context";
import {
	logTediRuntimeFailure,
	logTediRuntimeState,
} from "./runtime-failure-log";
import { createWebSearchAiTools } from "./web-search-tool";
import { createPoppyAgentAiTools } from "./poppy-agent-tools";
import { withTimeout } from "./with-timeout";
import { createWorkApprovalAiTools as workAiTools } from "./work-approval-tools";
type ActiveTurnBinding = NonNullable<AgentTediDO["activeTurnBinding"]>;

export interface RuntimeToolAuthorityHost {
	mcpRuntime: AgentTediDO["mcpRuntime"];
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
		const { tediId, orgId } = this.state;
		if (!tediId) return null;
		const { AgentMcpRuntime } = await import("./mcp-client-runtime");
		const runtime = new AgentMcpRuntime(
			this.env,
			tediId,
			orgId,
			(event) => this.publishRuntimeObservation(event),
			(conversationId) =>
				this.computerWorkspace({ kind: "conversation", key: conversationId })
					.workspace,
			undefined,
			this.ctx.storage,
		);
		if (skipInitialSync) return (this.mcpRuntime = runtime);
		// A failed first sync must NOT strand the turn tool-less. Cache the runtime
		// anyway: downstream executeTool()/ensureSynced() calls retry (the failed
		// sync did not advance lastSyncAt), so transient upstream blips self-heal
		// within the same turn or on the next one. Report the sync's own failure
		// whenever it settles. The guard below only bounds how long turn setup
		// waits: the listServers call alone usually takes longer than it, and the
		// sync keeps running for tool access to join, so the guard elapsing is
		// not a failure (Work a2fd094c: logging it gave ~10 warnings an hour).
		const sync = runtime.ensureSynced();
		sync.catch((err) =>
			console.warn(
				"[isolate-mcp] runtime init sync failed (will retry on next tool access)",
				{ exception: exceptionTopology(err) },
			),
		);
		try {
			// ensureSynced() can HANG on a cold DO (a wedged upstream/AIH resolve),
			// which would leave the facet turn setup pending at run.started.
			await withTimeout(
				sync,
				COLD_MCP_SYNC_TIMEOUT_MS,
				"mcp ensureSynced (cold-start guard)",
			);
		} catch {
			// Reported above if the sync failed; otherwise it is still running.
		}
		this.mcpRuntime = runtime;
		return runtime;
	},
	async proposeCodemodeExecuteApproval(
		this: RuntimeToolAuthorityHost,
		input: {
			approvalRequestId: string;
			executionId: string;
			sessionKey: string;
			codeHash: string;
			conversationId: string;
			executionMode?: "session_replay" | "durable_call";
			homeRunId?: string;
			childRunId?: string;
			pendingSeq?: number;
			connector?: string;
			method?: string;
			repairAttempt?: number;
		},
	): Promise<string | null> {
		if (!this.env.API_SERVICE) {
			await this.scheduleCodemodeApprovalRepair(input);
			return null;
		}
		const tediId = identityValue(this.state.tediId);
		const orgId = identityValue(this.state.orgId);
		if (!tediId || !orgId) {
			await this.scheduleCodemodeApprovalRepair(input);
			return null;
		}
		const conversationId =
			input.conversationId ??
			this.activeTurnBinding?.conversationId ??
			buildTediConversationId({
				tediRef: this.state.slug || tediId,
				sessionKey: input.sessionKey,
			});
		try {
			const data = await callRpc<{
				approvalRequestId?: string;
			}>(
				"kernelRuntime/proposeCodemodeExecute",
				{
					tediId,
					orgId,
					conversationId,
					sessionKey: input.sessionKey,
					executionId: input.executionId,
					codeHash: input.codeHash,
					approvalRequestId: input.approvalRequestId,
					...(input.executionMode
						? { executionMode: input.executionMode }
						: {}),
					...(input.homeRunId ? { homeRunId: input.homeRunId } : {}),
					...(input.childRunId ? { childRunId: input.childRunId } : {}),
					...(input.pendingSeq !== undefined
						? { pendingSeq: input.pendingSeq }
						: {}),
					...(input.connector ? { connector: input.connector } : {}),
					...(input.method ? { method: input.method } : {}),
				},
				{
					apiUrl: "https://api",
					fetch: serviceBindingFetch(this.env.API_SERVICE),
					headers: {
						"X-Service-Binding": "true",
						"X-Tedix-Org-Id": orgId,
					},
				},
			);
			const approvalRequestId =
				typeof data.approvalRequestId === "string"
					? data.approvalRequestId
					: null;
			if (!approvalRequestId) await this.scheduleCodemodeApprovalRepair(input);
			return approvalRequestId;
		} catch (error) {
			console.warn(
				`[durable-codemode] approval bridge failed for ${input.executionId}`,
				{ exception: exceptionTopology(error) },
			);
			await this.scheduleCodemodeApprovalRepair(input);
			return null;
		}
	},
	async scheduleCodemodeApprovalRepair(
		this: RuntimeToolAuthorityHost,
		input: {
			approvalRequestId: string;
			executionId: string;
			sessionKey: string;
			codeHash: string;
			conversationId: string;
			executionMode?: "session_replay" | "durable_call";
			homeRunId?: string;
			childRunId?: string;
			pendingSeq?: number;
			connector?: string;
			method?: string;
			repairAttempt?: number;
		},
	): Promise<void> {
		const repairAttempt = input.repairAttempt ?? 0;
		if (repairAttempt >= 5) {
			logTediRuntimeState("tedi.codemode.approval_repair_exhausted", "error");
			return;
		}
		try {
			await this.schedule(
				30 * 2 ** repairAttempt,
				"repairCodemodeExecuteApproval",
				{ ...input, repairAttempt: repairAttempt + 1 },
				{ idempotent: true, retry: { maxAttempts: 3 } },
			);
		} catch (error) {
			logTediRuntimeFailure(
				"tedi.codemode.approval_repair_schedule_failed",
				error,
			);
		}
	},
	async repairCodemodeExecuteApproval(
		this: RuntimeToolAuthorityHost,
		input: {
			approvalRequestId: string;
			executionId: string;
			sessionKey: string;
			codeHash: string;
			conversationId: string;
			executionMode?: "session_replay" | "durable_call";
			homeRunId?: string;
			childRunId?: string;
			pendingSeq?: number;
			connector?: string;
			method?: string;
			repairAttempt?: number;
		},
	): Promise<void> {
		const approvalRequestId = await this.proposeCodemodeExecuteApproval(input);
		if (!approvalRequestId) return;
		const key = durableCodeCorrelationKey(input.executionId);
		const correlation = await this.ctx.storage
			.get<DurableCodeRunCorrelation>(key)
			.catch(() => undefined);
		if (!correlation || correlation.approvalPendingSeq !== input.pendingSeq)
			return;
		await this.ctx.storage.put<DurableCodeRunCorrelation>(key, {
			...correlation,
			approvalRequestId,
		});
	},
	async drainPendingCodemodeExecutions(
		this: RuntimeToolAuthorityHost,
	): Promise<void> {
		let tediId = identityValue(this.state.tediId);
		if (!tediId) {
			const resolved = await this.resolveIdentityFromD1();
			tediId = resolved?.tediId;
		}
		if (!tediId) return;

		const execStore = new CmExecutionStore(this.getSqlRunner());
		const parked = execStore.listParked(10);
		if (parked.length === 0) return;

		const sessionGate = new CmSessionGate(this.ctx.storage);
		const db = coreQueryDb(this.env);

		for (const row of parked) {
			const approvalRequestId = row.approval_request_id;
			if (!approvalRequestId) continue;
			let card: {
				status: string;
				tediId: string;
				payload: string;
			} | null = null;
			try {
				card = await getTediRuntimeApproval(db, approvalRequestId);
			} catch (error) {
				logTediRuntimeFailure(
					"tedi.runtime.codemode_drain_failed",
					error,
					"warn",
					{
						stage: "approval_lookup",
						executionId: row.id,
						approvalRequestId,
					},
				);
				continue;
			}
			if (!card || card.tediId !== tediId) continue;
			// Defense-in-depth: confirm the card is a codemode-execute card.
			let kind: unknown;
			try {
				kind = (JSON.parse(card.payload) as { kind?: unknown })?.kind;
			} catch {
				continue;
			}
			if (kind !== CODEMODE_EXECUTE_WRITE_KIND) continue;

			if (card.status === "approved") {
				try {
					await sessionGate.authorizeReplay({
						sessionKey: row.session_id,
						codeHash: row.code_hash,
						sourceExecutionId: row.id,
						authorizedBy: "operator",
					});
					execStore.markReplayAuthorized(row.id, "operator");
					console.log(
						JSON.stringify({
							_cm: "execute_replay_authorized",
							executionId: row.id,
							sessionKey: row.session_id,
							approvalRequestId,
							codeHash: row.code_hash,
						}),
					);
				} catch (error) {
					logTediRuntimeFailure(
						"tedi.runtime.codemode_drain_failed",
						error,
						"warn",
						{
							stage: "replay_authorization",
							executionId: row.id,
							approvalRequestId,
						},
					);
				}
			} else if (
				card.status === "rejected" ||
				card.status === "cancelled" ||
				card.status === "expired"
			) {
				execStore.markAbandoned(row.id, `card_${card.status}`);
			}
		}
	},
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
