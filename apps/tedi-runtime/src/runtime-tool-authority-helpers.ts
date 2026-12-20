import { coreQueryDb } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import { CODEMODE_EXECUTE_WRITE_KIND } from "@tedix/api-contract/schemas/codemode-execute-write";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { getTediRuntimeApproval } from "@tedix/db/queries/tedi-runtime-bootstrap";
import { CmSessionGate } from "./cm-execution-gate";
import { CmExecutionStore } from "./cm-execution-store";
import {
	durableCodeCorrelationKey,
	type DurableCodeRunCorrelation,
} from "./durable-codemode-lifecycle";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import { COLD_MCP_SYNC_TIMEOUT_MS, identityValue } from "./facet-turn-context";
import {
	logTediRuntimeFailure,
	logTediRuntimeState,
} from "./runtime-failure-log";
import type { RuntimeToolAuthorityHost } from "./runtime-tool-authority";
import { withTimeout } from "./with-timeout";

export async function initializeMcpRuntime(
	host: RuntimeToolAuthorityHost,
	tediId: string,
	orgId: string | undefined,
	skipInitialSync: boolean,
): Promise<AgentMcpRuntime> {
	const { AgentMcpRuntime } = await import("./mcp-client-runtime");
	const runtime = new AgentMcpRuntime(
		host.env,
		tediId,
		orgId,
		(event) => host.publishRuntimeObservation(event),
		(conversationId) =>
			host.computerWorkspace({ kind: "conversation", key: conversationId })
				.workspace,
		undefined,
		host.ctx.storage,
	);
	if (skipInitialSync) return runtime;

	// Bound the initial wait without cancelling discovery. A failed sync leaves
	// the runtime usable: the next tool access can retry on the same instance.
	const sync = runtime.ensureSynced();
	sync.catch((err) =>
		console.warn(
			"[isolate-mcp] runtime init sync failed (will retry on next tool access)",
			{ exception: exceptionTopology(err) },
		),
	);
	try {
		await withTimeout(
			sync,
			COLD_MCP_SYNC_TIMEOUT_MS,
			"mcp ensureSynced (cold-start guard)",
		);
	} catch {
		// Reported above if the sync failed; otherwise it is still running.
	}
	return runtime;
}

export const codemodeApprovalAuthority = {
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
};
