import type { HomeAttachmentPart } from "./attachment-content";
import type { KernelContext } from "./context-assembly";
import type {
	KernelExecutionAttempt,
	KernelGatewayContext,
} from "./gateway-attribution";
import type { KernelEnv, SelectedKernelModel } from "./llm";
import type { RouteChoice, RouteDecisionObservation } from "./route-decision";
import type { KernelRouteDecision } from "./route-schema";
import type { KernelRouteTraceInput, KernelRouteUsage } from "./route-usage";

export interface KernelRouteAttempt {
	model: string;
	outcome: "succeeded" | "invalid" | "timeout" | "unavailable" | "denied";
	ms: number;
}

/** Route decision stamped by the server with the router's content-hash version. */
type StampedKernelRouteDecision = KernelRouteDecision & {
	routerVersion: string;
};

/** Decision fields stay top-level so the result can flow into run metadata. */
export type PlanKernelRouteResult = StampedKernelRouteDecision & {
	modelRef?: string;
	usage: KernelRouteUsage;
	/** Provider request captured at the call site, retained only for the redacted trace writer. */
	traceInput: KernelRouteTraceInput;
	/** Stamped into run metadata as `kernelRouteHedge`; null on the buffered path. */
	hedge: KernelRouteHedge | null;
	recovery?: "invalid_route_decision" | "invalid_route_details";
};

/** Outcome of the streamed route pass's single hedge. */
export interface KernelRouteHedge {
	fired: boolean;
	/** The configured deadline; 0 means the hedge is disabled. */
	afterMs: number;
	winner: "primary" | "hedge";
	/** Tokens the provider reported for the aborted request, if any. */
	loserTokens: { input: number | null; output: number | null } | null;
	/** Admission id of the aborted request (its reservation stays unsettled). */
	loserExecutionId: string | null;
	/** Measured from each request's own dispatch, or null if it produced no partial. */
	primaryFirstPartialMs: number | null;
	hedgeFirstPartialMs: number | null;
}

/**
 * With `onAnswerDelta`, the planner uses structured streaming and holds answer
 * deltas until the route kind is known. Malformed decisions get one re-ask and
 * then a tool-free fallback. Every inference attempt remains metered.
 */
export type PlanKernelRouteArgs = {
	images?: (string | HomeAttachmentPart)[];
	content: string;
	context: KernelContext;
	decisionMode?: "shadow" | "enforce";
	decisionModel?: () => Promise<RouteDecisionObservation>;
	/** Server-selected choice; never sourced from writer output. */
	routeChoice?: RouteChoice;
	onExecutionAttempts?: (attempts: readonly KernelExecutionAttempt[]) => void;
	onRouteAttempts?: (attempts: readonly KernelRouteAttempt[]) => void;
	model: SelectedKernelModel | null;
	/** Worker configuration for caller attribution. */
	env?: KernelEnv | null;
	/** Token-delta sink for fixed and Auto models. Sink errors are advisory. */
	onAnswerDelta?: (delta: string) => void;
	/**
	 * Display-only provisional `details.rationale` for action routes. It is
	 * superseded by the settled route and never enters the ledger, accounting,
	 * or approvals. Sink errors are advisory.
	 */
	onRationaleDelta?: (delta: string) => void;
	/** Idle bound (ms) for the streaming pass, reset on every chunk. */
	streamIdleMs?: number;
	/** Flat bound (ms) for the buffered generation pass. */
	generationTimeoutMs?: number;
	/** Threaded into `cf-aig-metadata` for cost attribution. */
	organizationId?: string;
	/** Full immutable correlation for the selected routing model. */
	gatewayContext?: KernelGatewayContext;
	/**
	 * Per-turn operator abort, combined with every provider timeout signal.
	 * Cancellation returns null without starting a second dispatch. The run
	 * is already durably canceled when the caller handles that result.
	 */
	abortSignal?: AbortSignal;
	readSteering?: () => Promise<string[]>;
};
