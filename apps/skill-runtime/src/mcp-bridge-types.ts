import type { CapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";

/** Props attached to a tenant-specific McpBridge stub. */
export interface McpBridgeProps {
	manifest: CapabilityManifest;
	/** Set only on the platform-owned ReasonBridge, never from a skill request. */
	reasonTurn?: true;
	tediId: string;
	/** Owning organization's Code Mode aggregate app slug. */
	aggregateMcpSlug: string;
	/** Owning tedi's configured namespace within that aggregate. */
	tediNamespace?: string | null;
	orgId: string;
	skillId: string;
	runId: string;
	executionEpoch: number;
	namespaceToSlug: Record<string, string>;
	mcpBaseHost: string;
	/**
	 * Service token / scope to authenticate against apps/mcp. This is the
	 * platform service token — apps/mcp checks `X-Service-Binding` and uses
	 * the supplied tediId/orgId to scope calls.
	 */
	serviceToken: string;
	/**
	 * Run-starter provenance from the admission row. Host-side
	 * props, so tenant workflow code can neither read nor forge it; the
	 * gateway turns "user:*" values into an operator-consent attestation on
	 * tedi-bound dispatches.
	 */
	startedBy?: string | null;
	/** Canonical Work Item admitted with the run; host-owned provenance. */
	workItemId?: string | null;
}

export interface McpBridgeEnv {
	MCP_SERVICE: Fetcher;
}

export interface McpToolCallParams {
	name: string;
	arguments: unknown;
	_meta?: Record<string, unknown>;
}
