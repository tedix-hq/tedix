import type { LlmClient } from "./llm-client.js";

export interface BrainDigest {
	summary: string;
	factCount: number;
	compiledAt: string;
	domains: string[];
	domainNames: string[];
	/** Stable hash of the exact fact/domain input used for this digest. */
	sourceFingerprint: string;
	/**
	 * IDs (or first-64-char content prefix) of facts that were budget-dropped
	 * rather than silently omitted. Populated only when facts exceed the token
	 * cap after the LLM pass — callers can surface this to operators so the
	 * channel is honest, never silent.
	 */
	droppedFactIds?: string[];
}

export interface CompileBrainDigestOptions {
	/** LLM client used to distill the grouped facts into a reference digest. */
	llm: LlmClient;
	/** Deployment / model name for the digest compile call. */
	model: string;
	/** Abort signal forwarded to the LLM transport (callers timeout-guard). */
	signal?: AbortSignal;
	/** Last persisted digest. Reused without inference when its source is unchanged. */
	previousDigest?: BrainDigest | null;
}
