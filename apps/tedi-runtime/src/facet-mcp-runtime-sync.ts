import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import type { McpFacetTurnInput } from "./facet-mcp-turn-input";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import {
	COLD_MCP_SYNC_TIMEOUT_MS,
	SUPERVISED_MCP_SYNC_TIMEOUT_MS,
} from "./facet-turn-context";
import { withTimeout } from "./with-timeout";

type McpRuntimeHost = Pick<
	RuntimeFacetTurnsHost,
	| "env"
	| "state"
	| "getMcpRuntime"
	| "publishRuntimeObservation"
	| "computerWorkspace"
>;

/** The turn's MCP runtime and the timing and failure of its first sync. */
export interface FacetMcpRuntimeSync {
	mcpRuntime: AgentMcpRuntime | null;
	/** Supervised or personal turns get their own runtime, never the parent's. */
	isolatedRequest: boolean;
	syncMs: number;
	/** A supervised sync failure the delegation preflight reports once. */
	syncFailure?: { error: unknown; reported: boolean };
}

/**
 * Connections carry the calling run's personal-read lookup and trace.
 * Isolate them per turn so a scheduled or concurrent turn cannot borrow
 * another request's binding or its supervised credentials. The runtime
 * module stays lazily loaded; starting its fetch beside the platform client
 * keeps a cold import out of the sync's critical path.
 */
export async function resolveFacetMcpRuntime(
	host: McpRuntimeHost,
	input: Pick<
		McpFacetTurnInput,
		"runId" | "homeRunId" | "workItemId" | "personalRequest"
	>,
	options: { supervised: boolean; preflightRequired: boolean },
): Promise<FacetMcpRuntimeSync> {
	const { supervised, preflightRequired } = options;
	const runtimeModule = import("./mcp-client-runtime");
	runtimeModule.catch(() => undefined);
	const isolatedRequest = supervised || input.personalRequest === true;
	const tediId = host.state.tediId;
	const mcpRuntime = !isolatedRequest
		? await host.getMcpRuntime()
		: tediId
			? new (await runtimeModule).AgentMcpRuntime(
					host.env,
					tediId,
					host.state.orgId,
					(event) => host.publishRuntimeObservation(event),
					(conversationId) =>
						host.computerWorkspace({
							kind: "conversation",
							key: conversationId,
						}).workspace,
					supervised
						? {
								runId: input.runId,
								homeRunId: input.homeRunId!,
								workItemId: input.workItemId!,
							}
						: undefined,
				)
			: null;
	const result: FacetMcpRuntimeSync = {
		mcpRuntime,
		isolatedRequest,
		syncMs: 0,
	};
	if (isolatedRequest && mcpRuntime) {
		const syncStartedAt = Date.now();
		const sync = mcpRuntime.ensureSynced();
		if (supervised) {
			// The cold-start guard can expire during a healthy server-list read.
			// Wait for the child's own connections before assembling its tools.
			try {
				await withTimeout(
					sync,
					SUPERVISED_MCP_SYNC_TIMEOUT_MS,
					"supervised MCP sync",
				);
			} catch (error) {
				if (preflightRequired) result.syncFailure = { error, reported: false };
				console.warn(
					"[isolate-mcp] supervised MCP sync unavailable; no parent credential fallback",
					{ exception: exceptionTopology(error) },
				);
			}
		} else {
			sync.catch((error) =>
				console.warn("[isolate-mcp] personal-request MCP sync failed", {
					exception: exceptionTopology(error),
				}),
			);
			try {
				await withTimeout(
					sync,
					COLD_MCP_SYNC_TIMEOUT_MS,
					"personal-request MCP sync",
				);
			} catch {
				// A pending sync can be joined on first tool access.
			}
		}
		result.syncMs = Date.now() - syncStartedAt;
	}
	return result;
}

/**
 * Run one delegation preflight probe on the child's own MCP credential.
 * The first call after a failed sync reports that failure; later calls retry
 * the sync before probing.
 */
export async function runFacetMcpPreflightCode(
	sync: FacetMcpRuntimeSync,
	code: string,
) {
	const { mcpRuntime } = sync;
	if (!mcpRuntime)
		throw new Error(
			"Delegation preflight failed: child MCP credential unavailable",
		);
	if (sync.syncFailure) {
		if (!sync.syncFailure.reported) {
			sync.syncFailure.reported = true;
			throw sync.syncFailure.error;
		}
		const syncStartedAt = Date.now();
		await withTimeout(
			mcpRuntime.ensureSynced({ force: true }),
			SUPERVISED_MCP_SYNC_TIMEOUT_MS,
			"supervised MCP sync",
		);
		sync.syncMs += Date.now() - syncStartedAt;
		sync.syncFailure = undefined;
	}
	return mcpRuntime.executeTool(
		"tedix_mcp_code",
		{ code },
		{
			resultAudience: "machine",
		},
	);
}
