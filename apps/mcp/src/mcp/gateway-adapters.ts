/**
 * The MCP gateway's ComplianceAdapter and AccountabilityAdapter.
 *
 * `check` runs the gateway's existing per-call gates (annotation assertion,
 * tier rate limit, destructive approval) and reduces what they found to the
 * shared `evaluateCall` facts, so a workspace object binding and a gateway
 * tool produce the same decision for the same call. The original gate
 * response is kept on the adapter so callers return the message clients and
 * tests already know.
 *
 * `append` stores one ChangeRecord per call that changed something or was
 * refused, through the API (one insert, no read); `needsChangeRecord` in
 * `change-record-policy.ts` decides. An applied read or liveness report is
 * returned unstored (`sequence` 0) and writes nothing — except for Work
 * tools, whose every call is recorded again now that the ledger lives in
 * the organization's log store instead of the main database. A record holds
 * arguments only as `argsHash`. The gateway picks its `id` and `recordedAt`.
 *
 * A refused call waits for its record. A call that was allowed and has run
 * does not: the write is handed to `ctx.waitUntil` and the response returns
 * at once, so the ledger adds no latency to a working tool call. Without an
 * execution context the write is awaited.
 *
 * The returned record of a background write has `sequence` 0
 * (`UNSTORED_SEQUENCE`); its stored sequence is known only when it is read
 * back with `get` or `list`. Sequence is storage order, so a background
 * write can land after a later refusal: use `recordedAt` for call order.
 *
 * A ledger outage must not take tool calls down with it. An awaited write
 * that fails or is slow returns `sequence` 0 and keeps retrying in the
 * background, where an earlier try that lands late still counts. A record
 * never confirmed is logged as `gateway_change_record_lost`; one confirmed
 * only after a failed try as `gateway_change_record_stored_after_retry`.
 * Refusal telemetry is a separate stream.
 */
import type { ToolAnnotations } from "@modelcontextprotocol/server";
import type { CallOutcome, ChangeRecord } from "@tedix/agent-governance/types";
import type { DestructiveApprovalOptions } from "./governance";
import type { requireDestructiveToolApproval } from "./destructive-approval";
import type { AppTool, ServerContext } from "./server-context";
import type { ToolGatewayRouteState } from "./handler-types";

/** What the ledger needs from a request: who called, for which app, and the API. */
export type LedgerContext = Partial<
	Pick<
		ServerContext,
		| "env"
		| "ctx"
		| "appId"
		| "appSlug"
		| "app"
		| "callerIdentity"
		| "personalAgentSession"
		| "traceId"
		| "apiClient"
	>
>;
export type GateContext = Parameters<typeof requireDestructiveToolApproval>[0] &
	LedgerContext;
export type GateTool = Parameters<typeof requireDestructiveToolApproval>[1] &
	Pick<AppTool, "inputSchema"> &
	Partial<Pick<AppTool, "meta" | "writeCapability">>;

export interface GatewayCallGates {
	agent: GateContext;
	tool: GateTool;
	annotations: ToolAnnotations | undefined;
	args: Record<string, unknown>;
	approval?: DestructiveApprovalOptions;
	/** Namespaced name for Code Mode, else the tool id. */
	toolName?: string;
	/** Request surface, for the ledger row. */
	surface?: "mcp_gateway" | "mcp_codemode" | "mcp_widget";
	/**
	 * Per-call holder shared with the transport: when an organization tool
	 * gateway diverts the call (Work 464d6b8c), the transport writes the
	 * pinned revision here and the ledger records it.
	 */
	toolGateway?: ToolGatewayRouteState;
}

/** A call refused before the gates ran, which may be before a server exists. */
export type GatewayRefusedCall = Omit<GatewayCallGates, "agent"> & {
	agent: LedgerContext;
};

export interface GatewayLedgerOptions {
	/** Work usage measurement includes successful reads and liveness calls. */
	recordAllCalls?: boolean;
	/** The called tool declares `skipAppliedChangeRecord` in its policy. */
	skipAppliedChangeRecord?: boolean;
	/** The Work Item the call was about, stamped on every record it writes. */
	subject?: ChangeRecord["subject"];
	/** Digest of the policy inputs the gates judged the call by. */
	policyDigest?: string;
	/** The call's org tool-gateway holder; read at append, after execution. */
	toolGateway?: ToolGatewayRouteState;
	/**
	 * Keeps unconfirmed writes retrying after the response when the ledger
	 * context has no `ctx`, as for a refusal at the edge.
	 */
	backgroundContext?: Pick<ExecutionContext, "waitUntil">;
}

export type { CallOutcome };
