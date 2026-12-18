import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import type { DiscoveryCache } from "./discovery-cache";
import type { CliTrafficComponent } from "./gateway-traffic";
import type { SessionRefreshOutcome } from "./stored-session-state";

export type FetchLike = (
	...args: Parameters<typeof fetch>
) => ReturnType<typeof fetch>;

/** Minimal MCP client surface the home client depends on (test seam). */
export interface McpClientLike {
	callTool(
		params: {
			name: string;
			arguments: Record<string, unknown>;
		},
		options: {
			resetTimeoutOnProgress: boolean;
			signal?: AbortSignal;
			timeout: number;
		},
	): Promise<unknown>;
	close(): Promise<void>;
}

export interface TedixHomeClientOptions {
	/** Override how the MCP connection is established (tests inject a fake). */
	connect?: () => Promise<McpClientLike>;
	/** Override raw modern Task requests (tests inject a fake). */
	fetch?: FetchLike;
	trafficComponent?: CliTrafficComponent;
	/** Resolve current credentials before each request, including long-command polls. */
	credentialProvider?: () => Promise<Record<string, string>>;
	headers: Record<string, string>;
	oauthProvider?: OAuthClientProvider & {
		requestAccessToken?: () => Promise<string | undefined>;
		authorizeInteractive?: (
			options: Parameters<
				typeof import("@modelcontextprotocol/client").auth
			>[1],
		) => Promise<void>;
		/**
		 * Renew the session from its refresh token. Duck-typed rather than importing
		 * WorkspaceOAuthProvider so the transport keeps no dependency on the
		 * concrete credential store.
		 */
		refreshSession?: (
			rejectedAccessToken?: string,
		) => Promise<SessionRefreshOutcome>;
		authorizeScopeChallenge?: (requiredScope: string) => Promise<void>;
	};
	timeoutMs?: number;
	url: string;
	/** Reuse a recent `server/discover` answer across CLI processes. */
	discoveryCache?: DiscoveryCache;
	/** Lease renewal can skip the cross-process cooldown and honor its own Retry-After. */
	skipSharedGatewayCooldown?: boolean;
}

export interface McpCallOptions {
	/** Explicit approval for this call's MRTR and Task input rounds only. */
	destructiveApprovalReason?: string;
	/** Fresh command-local identity; completed protocol capability only. */
	protocolSequence?: object;
	/** Raw bytes across every input/task response in this logical call. */
	maxResponseBytes?: number;
	/** Full saved revision reads use the Output wire size bound. */
	responseProfile?: "output-read";
	/** Absolute caller deadline; task/input/progress cannot renew it. */
	deadlineAt?: number;
	/** Additional bound starting at the first tools/call POST, after setup. */
	sendDeadline?: () => number;
	timeoutMs?: number;
	/** Set internally so one expired-session renewal never retries twice. */
	retriedAfterSessionRefresh?: boolean;
	/** Abort a task-backed call and request upstream tasks/cancel. */
	signal?: AbortSignal;
	/** Retry this idempotent read once when the shared MCP connection drops. */
	retryable?: boolean;
}
