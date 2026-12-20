import {
	type CompactionResult,
	DEFAULT_KEEP_RECENT_TOKENS,
} from "@tedix/tedi-session/session-repo";
import { observerCompletion } from "./observer-llm";
import { summarizeContextEntries } from "./pi-compaction";
import type { RuntimeMemoryHost } from "./runtime-memory";

export async function prepareCompaction(
	this: RuntimeMemoryHost,
	sessionKey: string,
	opts?: { keepRecentTokens?: number },
) {
	await this.ensureIdentity();
	// The input freezes the observer model; resolve the tedi's policy first so a
	// cold object does not freeze the unloaded-policy default instead.
	await this.ensureModelPolicy().catch(() => {});
	const modelRef = this.modelOverrideForSurface("observer")?.modelRef ?? null;
	const input = {
		kind: "session-compaction",
		sessionKey,
		options: {
			keepRecentTokens: opts?.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS,
			modelRef,
			deployment: modelRef?.startsWith("azure-openai/")
				? (this.observerDeploymentForTurn() ?? null)
				: null,
		},
		// The raw branch is the whole session history; journal its identity only.
		source: this.sessionRepo.getBranchFingerprint(sessionKey),
	};
	const operationId = `${this.state.tediId}:compaction:${await this.runtimeReceiptHash(input)}`;
	await this.acceptRuntimeTurn(operationId, sessionKey, input);
	const key = `runtime-compaction:${operationId}`;
	return this.ctx.storage.transactionSync(() => {
		const previous = this.ctx.storage.kv.get<{
			input: typeof input;
			stage: "accepted" | "running" | "completed";
			result?: CompactionResult | null;
			modelReceipt?: unknown;
		}>(key);
		if (previous && JSON.stringify(previous.input) !== JSON.stringify(input))
			throw new Error("Compaction immutable input changed");
		if (!previous) this.ctx.storage.kv.put(key, { input, stage: "accepted" });
		return operationId;
	});
}

export type CompactionSummaryObserver = {
	onDispatchReady?: () => void;
	/** The summarizer returns null on any failure; this names the cause. */
	onFailure?: (error: unknown) => void;
	/** The provider answered, so its result is known even when unusable. */
	onReturned?: () => void;
};

export async function summarizeAdmittedCompaction(
	this: RuntimeMemoryHost,
	entries: Parameters<typeof summarizeContextEntries>[1],
	previousSummary: string | undefined,
	sessionKey: string,
	options: { modelRef: string | null; deployment: string | null },
	operationId: string,
	observer?: CompactionSummaryObserver,
) {
	return summarizeContextEntries(
		this.env,
		entries,
		previousSummary,
		this.tediAigMetadata("observer:session-compaction", { sessionKey }),
		{
			modelRef: options.modelRef ?? undefined,
			deployment: options.deployment ?? undefined,
			// Paid inference refuses a call without the accepted operation's origin.
			beforeDispatch: this.observerBeforeDispatch(
				operationId,
				operationId,
				observer?.onDispatchReady,
			),
		},
		async (call) => {
			try {
				const text = await observerCompletion(call);
				observer?.onReturned?.();
				return text;
			} catch (error) {
				observer?.onFailure?.(error);
				throw error;
			}
		},
	);
}
