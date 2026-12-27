import type { AdaptiveRoutingContext } from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import type { ModelGenerationSettings } from "@tedix/api-contract/schemas/model-generation";
import type { TurnExecutionRestriction } from "@tedix/api-contract/schemas/turn-execution-restriction";
import type { DelegatedTurnBudget } from "./delegation-budget";
import type { FacetToolDescriptor } from "./facet-tool-descriptors";
import type {
	FacetBudgetName,
	FacetBudgetStopReason,
	FinalReportStop,
} from "./facet-turn-stop";
import type { AigMetadata } from "./llm";
import type { FacetTurnUsage } from "./step-telemetry";
import type { SelectedConversationModelIdentity } from "./turn-model-attribution";
import type { WorkflowImageRef } from "./workflow-image-handoff";

export interface ConversationFacetState {
	stopForApproval?: boolean;
	approvalNotice?: string | null;
	modelCatalog?: ModelCatalogConfig;
	delegationBudget?: DelegatedTurnBudget;
	/** Authenticated parent-stamped transport identity; never a model/tool authority grant. */
	turnMetadata?: Record<string, unknown> | null;
	/** Parent-stamped full system prompt (persona + addenda + MCP notes). */
	system: string | null;
	/** Stable parent-owned system prefix eligible for provider prompt caching. */
	stableSystemPrefix?: string | null;
	promptCacheSurface?: string | null;
	/** Opaque tenant+tedi+surface+prefix cache namespace. */
	promptCacheKey?: string | null;
	/** Parent-stamped per-role model ref (modelPolicy.chatModelRef). */
	modelRef: string | null;
	observerModelRef?: string | null;
	observerDeployment?: string | null;
	/**
	 * Server-derived facts authorizing adaptive routing for this exact turn.
	 * Null is a denial and is deliberately persisted so a later ineligible turn
	 * cannot inherit a prior maintenance cycle's authority after hibernation.
	 */
	adaptiveRouting: AdaptiveRoutingContext | null;
	/** Parent-stamped AI Gateway attribution, persisted across facet eviction. */
	aigMetadata: AigMetadata | null;
	/** Session key this facet serves (facet name is its sanitized form). */
	sessionKey: string | null;
	/**
	 * Active turn's runId — the key into the parent's per-turn tool registry.
	 * Stamped per turn; a tool proxy call outside a live parent registry entry
	 * (e.g. after a parent eviction) interrupts until the parent rebuilds it.
	 */
	runId: string | null;
	/** Persisted stop fence: a restart must not erase a budget/step stop. */
	recoveryBlockedRunId?: string | null;
	/** Cleared only when the parent deliberately rebuilds the tool registry. */
	toolRegistryUnavailableRunId?: string | null;
	/** Parent loop-policy step ceiling for this turn (null → no step-count stop;
	 * the turn is bounded by wall clock and the daily budget only). */
	maxSteps: number | null;
	/** Optional surface-specific response ceiling (null → full facet allowance). */
	maxOutputTokens?: number | null;
	/** Optional surface-specific reasoning effort. */
	reasoning?: ModelGenerationSettings["reasoningEffort"] | null;
	generation?: ModelGenerationSettings;
	executionRestriction?: TurnExecutionRestriction | null;
	/** The turn's tool surface, persisted so getTools() survives eviction. */
	toolDescriptors: FacetToolDescriptor[];
	/** Completed turns on this facet (identity across hibernation). */
	turnCount: number;
	selectedTurnModels?: SelectedConversationModelIdentity[];
	finalReportStop?: FinalReportStop | null;
	budgetStop?: { kind: FacetBudgetStopReason; reason: string } | null;
	/** Provider error text of the last settled model step; null when it finished cleanly. */
	lastModelError?: string | null;
	/** Canonical successful tools-off answer; invalidated before the next round. */
	lastToolsOffAnswer?: { runId: string; textSha256: string } | null;
	imageRefs?: WorkflowImageRef[];
}

export const EMPTY_CONVERSATION_FACET_STATE: ConversationFacetState = {
	system: null,
	modelRef: null,
	adaptiveRouting: null,
	aigMetadata: null,
	sessionKey: null,
	runId: null,
	maxSteps: null,
	toolDescriptors: [],
	turnCount: 0,
};

export interface ConversationFacetTurnResult {
	assistantText: string;
	/** Present only when all model rounds producing fresh text agree. */
	modelIdentity?: SelectedConversationModelIdentity;
	requestId: string | null;
	turnCount: number;
	/** Total wall-clock inside the facet for this turn. */
	turnMs: number;
	/** Present when the mid-turn budget gate stopped the loop early (the daily
	 * token budget was exhausted mid-turn, or the absolute per-turn
	 * provider-call ceiling fired). The turn still settles normally with a
	 * clear notice appended to the assistant text. */
	stopReason?: FacetBudgetStopReason;
	/** Specific budget, when available in the stored facet receipt. */
	budgetName?: FacetBudgetName;
	/**
	 * Aggregate model-reported token usage for the turn, summed across the
	 * facet's native Pi provider calls (persisted in the run accounting journal).
	 * Absent when any attempt lacks measured usage (null-absent) so the parent's ledger
	 * mirror falls back to its own step buffer rather than fabricating a zero.
	 */
	usage?: FacetTurnUsage;
}
