import type * as z from "zod";
import type {
	RoutingScoreSchema,
	ScoredRoutingChoiceSchema,
} from "../schemas/routing-mode";
import type { CreditPoolReading } from "../schemas/runner-providers";
import type { ChoiceAllowance } from "./routing-allowance";

/** One runnable tool, provider, model and effort, as the picker sees it. */
export interface ScoringChoice {
	key: string;
	tool: string;
	model: string | null;
	effort: string | null;
	/** The runner's provider key for this route ("opencode/azure", "codex"). */
	provider?: string | null;
	/** Configured or plan-derived per-Attempt USD cost used when outcomes lack settled spend. */
	unitCost?: number | null;
	/** Whether the route spends metered credits or a subscription plan's allowance. */
	costBasis?: "metered_rate" | "subscription_share";
	creditPool?: CreditPoolReading;
	pace?: {
		allowanceLeftPercent: number;
		resetsAt: string;
		windowMinutes: number;
	};
	/** The runner's allowance forecast; subscription routes without one count as missing. */
	allowance?: ChoiceAllowance;
	runnerLoad?: number;
	/** Reserved for hard Work; other Work may use it only to spend surplus allowance. */
	reservedForHard?: boolean;
}

/** Recorded results for one tool, model and effort on a kind of Work. */
export interface ScoringOutcome {
	tool: string | null;
	model: string | null;
	effort: string | null;
	/**
	 * The provider key the runner recorded ("opencode-team/azure"). It keeps
	 * two provider instances serving the same model apart; older Attempts
	 * record none and count for any provider of their model.
	 */
	provider?: string | null;
	attempts: number;
	/** Succeeded or landed without verification, and not reworked later. */
	successes: number;
	/** Succeeded, or landed and later confirmed by a Check, review or approval. */
	verifiedSuccesses?: number;
	/** Landed but not yet confirmed or refuted; weighted below a verified success. */
	selfReportedSuccesses?: number;
	weightedAttempts: number;
	weightedSuccesses: number;
	/** Reported spend over all Attempts, in micro-USD. */
	costMicros: number;
	/** Attempts whose spend was reported. */
	pricedAttempts: number;
	/** Summed wall time of the Attempts that recorded one, in ms. */
	wallTimeMs?: number;
	/** Attempts that recorded a wall time. */
	timedAttempts?: number;
	/** Failures kept out of `attempts`: dispatch, infrastructure or unknown cause. */
	excludedFailures?: ExcludedFailures;
}

export type ExcludedFailures = NonNullable<ScoredChoice["excludedFailures"]>;

export type ScoredChoice = z.infer<typeof ScoredRoutingChoiceSchema>;

export type RoutingScore = z.infer<typeof RoutingScoreSchema>;
