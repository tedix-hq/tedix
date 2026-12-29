import type { TediMessageAttachment } from "@tedix/api-contract/schemas/cognitive-runtime";
import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import type { StewardCloseoutTargets } from "@tedix/api-contract/schemas/steward-closeout";
import type { DbClient } from "@tedix/db/client";
import type {
	CacheTrace,
	KernelContextCache,
} from "../../../kernel/context-cache";
import type { HomeInventorySnapshot } from "../../../kernel/inventory-snapshot";
import type { HomeAttachmentResolver } from "./attachment-content";
import type { KernelHistoryCheckpoint } from "./context-compaction-checkpoint";
import type { DispatchPolicyLayer } from "./dispatch-policy";
import type { KernelExecutionAttempt } from "./gateway-attribution";
import type { KernelEnv } from "./llm";
import type {
	KernelRouteHedge,
	PlanKernelRouteArgs,
} from "./route-planner-types";
import type { HomeDelegationEvidence } from "./route-response";
import type { KernelRouteDecision } from "./route-schema";
import type { KernelRouteTraceInput, KernelRouteUsage } from "./route-usage";

export interface KernelResult {
	homePlan?: HomePlan | null;
	assistantContent: string;
	route: KernelRouteDecision & { modelRef?: string };
	/** Trusted org-scoped routing hint; the member catalog must still authorize it. */
	workWriteGateway?: string | null;
	/**
	 * Present when a `delegate_tedi` route resolved a target tedi that carries a
	 * capability card. Records the constructed work order + the fail-closed
	 * auto-dispatch decision as durable evidence. The kernel-runtime turn body
	 * consumes this verdict and may spawn a supervised child run when the gate
	 * returns `auto` and autonomous dispatch is enabled.
	 */
	delegation?: HomeDelegationEvidence | null;
	/**
	 * Token usage of the route planner's single route pass — the one
	 * LLM call the kernel makes per turn. The turn body threads this into the
	 * kernel `bodyExecutionResult.usage`/`cost` so those fields populate instead
	 * of defaulting null. Absent when the planner fell back (model null / threw).
	 */
	routeUsage?: KernelRouteUsage | null;
	/** Single-hedge record of the streamed route pass (`route-planner.ts`); null when the pass was buffered. */
	routeHedge?: KernelRouteHedge | null;
	/** Fold to run AFTER settle (held on the DO); null when nothing to fold. */
	deferredHistoryCompaction?: (() => Promise<void>) | null;
	contextManifest: {
		version: 1;
		budgetTokens: number;
		sources: Array<{ name: string; count: number }>;
		historyCompaction: null | {
			compactedMessages: number;
			retainedMessages: number;
			source: "model" | "extractive";
		};
		assembly?: {
			contextReadsMs: number;
			rankingMs: number;
			rankingTimedOut: boolean;
			rankingSkipped: boolean;
		};
		/**
		 * Which slow-changing inputs the per-org context cache served this
		 * turn (`context-cache.ts`). Absent when the turn ran without a cache
		 * (inline fallback path); a live probe reads it to prove a hit.
		 */
		cache?: CacheTrace;
	};
	/** Model-facing request text and media shape, held only for the fail-closed
	 * redacted Kernel trace writer. Never persist this object in D1 metadata. */
	traceInput?: KernelRouteTraceInput;
}

export interface KernelTurnInput {
	readSteering?: () => Promise<string[]>;
	onExecutionAttempts?: (attempts: readonly KernelExecutionAttempt[]) => void;
	onRouteAttempts?: PlanKernelRouteArgs["onRouteAttempts"];
	/** The conversation's persisted compaction checkpoint (KernelDO storage). */
	previousHistoryCheckpoint?: KernelHistoryCheckpoint | null;
	/** Receives a NEW compaction checkpoint so the caller can persist it. */
	onHistoryCheckpoint?: (checkpoint: KernelHistoryCheckpoint) => void;
	/** The conversation's frozen inventory snapshot (KernelDO storage). */
	previousInventorySnapshot?: HomeInventorySnapshot | null;
	/** Receives a NEW inventory snapshot so the caller can persist it. */
	onInventorySnapshot?: (snapshot: HomeInventorySnapshot) => void;
	/**
	 * Per-request prompt budget (tokens) for the DEFERRED fold: when the route
	 * call's own prompt is over this budget's trigger, the turn hands back a
	 * fold to run after settle, so the NEXT turn starts from the checkpoint.
	 * Assembly before planning keeps the lane budget. Dormant unless set.
	 */
	promptTokenBudget?: number;
	/** Critical-path wait for the ranking wave (ms); `0` skips the reranks. */
	rankingBudgetMs?: number;
	holdDecisionWork?: (work: Promise<void>) => void;
	attachments?: TediMessageAttachment[];
	resolveAttachments?: HomeAttachmentResolver;
	db: DbClient;
	env: KernelEnv;
	organizationId: string;
	descopeUserId?: string;
	/** Gateway-verified external agent principal admitted at Home ingress. */
	externalAgentPrincipalId?: string;
	stewardCloseoutTargets?: StewardCloseoutTargets;
	/** The caller declared that the delegated tedi must publish with `git push`. */
	repositoryPublication?: "git_push";
	content: string;
	/** A request that passed Home ingress catalog admission. */
	modelRef?: string;
	/** True when Home ingress supplied its normal chat default. */
	modelRefIsDefault?: boolean;
	requireOwnModel?: boolean;
	/** Home conversation id — enables bounded conversation-history assembly
	 * (kernel conversational memory). Absent ⇒ today's history-less behavior. */
	conversationId?: string;
	planRequest?: { createdAt: string; objectiveId?: string };
	/** Immutable Home run correlation for paid route-planner inference. */
	runId?: string;
	/** Canonical Work Item when this Home turn already has one. */
	workItemId?: string;
	/** Compact initiating purpose. Defaults to `kernel:route`. */
	inferenceSource?: string;
	/** Ledger message id of the current turn's user message. Persist-first
	 * ordering inserts the `message.received` row before the kernel runs, so
	 * assembly must exclude it — the turn already arrives as `content`. */
	currentUserMessageId?: string;
	/** Advisory mid-turn progress callback (turn-work seam). The caller wraps it
	 * fail-soft, so a progress error never affects the turn. */
	onProgress?: (progress: KernelTurnProgress) => void;
	/**
	 * Optional session/conversation-scoped gating policy — the highest-precedence
	 * layer above the now-live tedi + org gating layers (precedence session → tedi
	 * → org, deny short-circuits). The tedi/org layers are sourced automatically
	 * from policy-pack `gatingPolicy` slots inside `runKernel`. Absent ⇒ the
	 * session layer is read from the conversation's stored standing decisions
	 * (`kernel_conversation_session_policies`, written by "Always allow this
	 * session"); a caller-supplied layer overrides that read. */
	sessionPolicy?: DispatchPolicyLayer | null;
	/**
	 * Optional per-turn operator-abort signal (`KernelDO.cancelTurn` — see
	 * `docs/engineering/cognition/kernel-execution-model.md` "Operator cancel"). Forwarded
	 * verbatim to `planKernelRoute`, which combines it with its own internal
	 * timeout/idle signals so an operator cancel actually stops the in-flight
	 * route-planner LLM call instead of running to completion unattended.
	 */
	abortSignal?: AbortSignal;
	/**
	 * Read side: the depth of this run in the parent→child→grandchild
	 * delegation chain, read from the incoming run metadata (stamped by
	 * `kernelDelegateRunner`). Threaded into `decideDelegationDispatch` so the
	 * `MAX_DELEGATION_DEPTH` bound is enforced end-to-end — a grandchild that
	 * itself tries to delegate is blocked. Absent ⇒ 0 (a top-level Home turn).
	 * See decisions/agentic-kernel-architecture.md.
	 */
	delegationDepth?: number;
	/**
	 * Delegating parent tedi of a nested (`delegationDepth > 0`) run and the
	 * tedi principal that asked Home for this turn, when either is known. Only
	 * used to prove the agent approver's independence; absent at depth > 0 the
	 * hold stays with the operator.
	 */
	parentTediId?: string | null;
	requesterTediId?: string | null;
	/**
	 * Per-org TTL cache for the slow-changing context inputs, owned by the org
	 * `KernelDO` (`context-cache.ts`). Absent on the inline fallback path, where
	 * no invalidation could reach it, so every read goes to D1.
	 */
	contextCache?: KernelContextCache;
	/** Whether the authenticated caller holds Work read authorization (`tedis:read` / `mcp:work.read`). */
	canReadWorkItems?: boolean;
}

/**
 * Machine-readable turn phase vocabulary. Mirrors `CHAT_RUNTIME_PHASES` in
 * `packages/chat-transport/src/runtime-frames.ts` (the cross-surface contract
 * the OS renders from); apps/api does not depend on that package, so the
 * values are restated here and pinned by `turn-work.test.ts`. Labels stay
 * display text; the phase is the stable contract.
 */
const KERNEL_TURN_PHASES = [
	"preparing_context",
	"planning",
	"generating",
	"using_tool",
	"delegating",
	"finalizing",
] as const;
export type KernelTurnPhase = (typeof KERNEL_TURN_PHASES)[number];

/**
 * Advisory progress forwarded to connected clients while the run is active.
 * Stages are display labels; use `phase` for machine-readable state.
 */
export interface KernelTurnProgress {
	stage: string;
	detail?: string;
	/**
	 * Optional machine-readable phase for the milestone. Coarse milestones that
	 * map onto the shared vocabulary carry it; KernelDO persists a
	 * `message.phase` live event per phase transition. Absent ⇒ display-only
	 * stage text (legacy milestones).
	 */
	phase?: KernelTurnPhase;
	/**
	 * Optional answer token delta — the streaming-answer variant. Emitted by the
	 * planner's single streaming route pass (answer_in_home) and the deterministic
	 * delivery chunker, so the Tedix OS can render the answer progressively
	 * instead of as one block. Delivery only: the durable run row keeps the final
	 * answer. Coarse milestones omit it.
	 */
	answerDelta?: string;
	/**
	 * Optional provisional rationale delta — the planner's `rationale` field as
	 * it streams, forwarded on every route (including the ones whose `answer`
	 * is null for the whole pass). Display only: it is never the durable answer
	 * and never feeds the ledger, accounting, approvals or cost attribution.
	 * The settled route supersedes it; an abort discards it.
	 */
	rationaleDelta?: string;
}

export type KernelRunner = (
	args: KernelTurnInput,
) => Promise<KernelResult | null>;
