import { type GoogleMcpStage, isGoogleMcp } from "./google-provider-error";
import type { ProviderIdentityProbeProfile } from "./provider-identity-probe";
import { callUpstreamMcpToolOnce } from "./upstream-mcp-client-once";

export type UpstreamProtocolEra = "modern_2026" | "legacy_streamable_2025";

export interface UpstreamToolCall {
	url: string;
	fetcher: typeof globalThis.fetch;
	/** Auth, tracing, attribution, and config-declared headers for every hop. */
	headers: Record<string, string>;
	toolName: string;
	readOnly?: boolean;
	args: Record<string, unknown>;
	/** D1 input schema; its `x-mcp-header` bindings drive `Mcp-Param-*`. */
	toolInputSchema?: Record<string, unknown>;
	/** Request `_meta` on a 2026-07-28 connection (protocol keys are added). */
	modernMeta?: Record<string, unknown>;
	/** Request `_meta` on a 2025-era session. */
	legacyMeta?: Record<string, unknown>;
	/** First-party binding that always serves the modern revision. */
	modernOnly: boolean;
	signal: AbortSignal;
	timeoutMs: number;
	/**
	 * Whether the downstream caller opted into the Tasks extension
	 * (`io.modelcontextprotocol/tasks`). When true, the tasks extension is
	 * declared toward the upstream on the modern era so a task-capable
	 * upstream may answer `tools/call` with CreateTaskResult.
	 */
	clientSupportsTasks?: boolean;
	/** Recheck connection policy after an upstream pause, before any replay. */
	reauthorize?: () => Promise<{ status: number; error: string } | undefined>;
	/** Internal only: constructed from an owner-reviewed immutable profile. */
	identityProbe?: {
		profile: ProviderIdentityProbeProfile;
		binding: string;
		secret: string;
		expectedDigest: string;
		assertions?: Array<{ path: string[]; value: string }>;
		revalidate: () => Promise<boolean>;
	};
}

export type UpstreamToolOutcome =
	| {
			ok: true;
			era: UpstreamProtocolEra;
			/** CallToolResult, or an input_required result the edge could not fulfil. */
			result: Record<string, unknown>;
	  }
	| {
			ok: false;
			status: number;
			error: string;
			providerStatus?: number;
			/** The provider itself answered 401: it does not accept the account. */
			credentialRefused?: true;
			providerCode?: string;
			providerReason?: string;
			providerStage?: GoogleMcpStage;
			retrySafe?: boolean;
			retryAfterMs?: number;
	  };

/** Retry transient Google failures only when the read is safe to repeat. */
export async function callUpstreamMcpTool(
	call: UpstreamToolCall,
): Promise<UpstreamToolOutcome> {
	const google = isGoogleMcp(call.url);
	for (let attempt = 0; ; attempt++) {
		if (attempt > 0) {
			const denied = await call.reauthorize?.();
			if (denied) return { ok: false, ...denied };
		}
		const outcome = await callUpstreamMcpToolOnce(call);
		if (
			outcome.ok ||
			!google ||
			!outcome.retrySafe ||
			attempt >= 2 ||
			call.signal.aborted ||
			(outcome.retryAfterMs ?? 0) > call.timeoutMs
		)
			return outcome;
		await new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				call.signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(
				done,
				Math.max(250 * 2 ** attempt, outcome.retryAfterMs ?? 0),
			);
			call.signal.addEventListener("abort", done, { once: true });
		});
		if (call.signal.aborted) return outcome;
	}
}
