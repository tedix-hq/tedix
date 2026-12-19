/**
 * Kernel — context assembly.
 *
 * Gathers a compact, token-bounded snapshot of org state (tedis, apps,
 * active work, top facts, recent rationale, speaker) for the Home route
 * planner, plus a bounded recent transcript of the active Home conversation
 * (read back from the canonical D1 ledger through the extracted
 * `@tedix/tedi-session` harness discipline — see `fetchConversationHistory`).
 * D1 reads and the optional personal-calendar read degrade independently.
 * Provider access remains bound to the admitted human request.
 */

import type { RetrievedSkillMatch } from "@tedix/context-core/skill-retrieval";
import type { DbClient } from "@tedix/db/client";
import type { App } from "@tedix/db/schema/apps";
import type { TediSessionMessage } from "@tedix/tedi-session/session-harness";
import type { HistorySummarizer } from "./context-compaction";
import type { StepPressure } from "./context-compaction-budget";
import type { KernelHistoryCheckpoint } from "./context-compaction-checkpoint";
import type {
	CacheTrace,
	KernelContextCache,
} from "../../../kernel/context-cache";
import type { HomeInventorySnapshot } from "../../../kernel/inventory-snapshot";
import {
	deriveApprovalAuthority,
	kernelContextApps,
} from "./context-app-capabilities";
import { replayContextHistory } from "./context-history";
import { blendHomeMemoryFacts } from "./context-memory";
import { kernelContextWorkItems, readHomeContextInputs } from "./context-reads";
import {
	applyHomeContextBudget,
	rankHomeContextCandidates,
} from "./context-relevance";
import { resolveReferencedSkills } from "./context-skill-references";
import type { ContextCandidateRanker } from "./jev-context-ranking";
import type { OpenWorkRequest } from "./open-work-requests";
import type { ReferencedWorkItem } from "./referenced-work-items";
import type { TediCapabilityCard } from "./tedi-capabilities";

export interface KernelContext {
	operatorUserId?: string;
	/** Installation capability, independent of a worker's standby/running state. */
	delegationAvailable?: boolean;
	savedToday?: string | null;
	personalCalendar?: string | null;
	tedis: {
		id: string;
		slug: string;
		name: string;
		scope?: "personal" | "organization" | null;
		ownerUserId?: string | null;
		role?: string;
		status?: string;
		/**
		 * Bounded capability card sourced from canonical D1 (see
		 * `getTediCapabilityCards`). Enriches the thin tedi entry so the planner's
		 * `delegate_tedi` step can move from recognition to authorized dispatch.
		 * Absent when the capability lookup failed (fail-soft → thin entry only).
		 */
		capability?: TediCapabilityCard;
		/**
		 * Bounded per-tedi delegation success prior derived from the kernel's
		 * tedi-selection eval lane (`summarizeTediSelectionPriors`). Lets past
		 * delegation outcomes bias future selection: surfaced into the roster as a
		 * `track-record=NN% (M turns)` token so the planner weighs it alongside the
		 * static capability card. Absent when priors are disabled, the read failed
		 * (fail-soft), or this tedi has no graded delegations yet — the roster then
		 * renders exactly as before (zero regression).
		 */
		selectionPrior?: { successRate: number; total: number };
	}[];
	apps: {
		slug: string;
		name: string;
		capabilities?: string[];
		/** A Code Mode gateway: it carries Tedix OS writes. Not rendered. */
		codeMode?: true;
	}[];
	/**
	 * Org-wide runnable workflow catalog (slug + title), surfaced so the planner
	 * can ground a `run_workflow` route on a real slug independent of whether a
	 * kernel-visible tedi carries the skill on its capability card. Sourced from
	 * `listKernelWorkflowCatalog`; bounded + deduped by slug.
	 */
	workflows: { slug: string; title: string }[];
	/**
	 * Active named capability references attached to this conversation. These are
	 * revalidated against the organization capability catalog on every turn and
	 * are planner context only: they never add MCP tools, scopes, or FGA grants.
	 */
	conversationCapabilities?: {
		id: string;
		capabilityId: string;
		replayName: string;
		name: string;
		slug: string;
		whyPresent: { type: string; actorId: string; attachedAt: string };
	}[];
	/** Immutable, revalidated artifact revision descriptors; context only. */
	conversationArtifactPins?: {
		id: string;
		artifactId: string;
		replayName: string;
		revision: { algorithm: "sha256"; digest: string };
		artifact: {
			name: string;
			kind: string;
			mimeType: string | null;
			uri: string;
		};
		state: "active" | "stale";
		whyPresent: { type: string; actorId: string; attachedAt: string };
	}[];
	workItems: {
		id: string;
		title: string;
		status: string;
		updatedAt?: string | null;
	}[];
	/**
	 * Work Items explicitly referenced by ID in this turn's message, resolved
	 * strictly within this organization under the caller's Work read scope.
	 */
	referencedWorkItems?: ReferencedWorkItem[];
	/**
	 * The organization's recent Home conversations, newest first — the same
	 * rows the conversation list shows. Read only when the operator message
	 * asks about conversations or chats; absent otherwise, so ordinary turns
	 * keep the same prompt.
	 */
	recentConversations?: {
		id: string;
		title: string | null;
		lastMessageAt: string | null;
	}[];
	/**
	 * Open Work requests (handoffs, questions, proposals) addressed to the
	 * operator, with the requestId and version a response needs. Read only when
	 * the message mentions them.
	 */
	openWorkRequests?: OpenWorkRequest[];
	facts: { text: string; confidence?: number }[];
	rationale: { action: string; category?: string; outcome?: string }[];
	/**
	 * The acting operator's org membership. `approvalAuthority` is the bounded,
	 * real authority flag derived from the member's org role (owner/admin → true;
	 * member/viewer/absent → false) — threaded into the delegation dispatch gate.
	 * This is only the approval flag, not the full Speaker Authority envelope.
	 */
	speaker: { role?: string; email?: string; approvalAuthority: boolean } | null;
	/**
	 * Bounded recent transcript of this Home conversation (oldest → newest),
	 * read back from the canonical D1 ledger (`kernel_runtime_events`). Empty when
	 * no `conversationId` was provided, the conversation is new, or the
	 * transcript read failed (fail-soft). The current turn's already-persisted
	 * user message is excluded — it reaches the planner separately as the
	 * operator message. Untrusted content: render fenced, never as instructions.
	 *
	 * This is the replay projection, not the canonical transcript. Under budget
	 * pressure the oldest turns are folded into a leading checkpoint message (see
	 * {@link historyCheckpoint} and `context-compaction.ts`); the canonical ledger
	 * rows are never touched, so the UI still pages back through every turn.
	 */
	history: TediSessionMessage[];
	/** Wall time of the assembly waves (stamped on the context manifest). */
	assemblyTimings?: {
		contextReadsMs: number;
		rankingMs: number;
		rankingTimedOut: boolean;
		rankingSkipped: boolean;
	};
	/**
	 * Present when this turn's replay history was compacted: what the leading
	 * checkpoint message stands in for. Observability only — the checkpoint text
	 * itself already rides in {@link history}.
	 */
	historyCheckpoint?: KernelHistoryCheckpoint;
	/**
	 * Provider-reported prompt tokens of the newest persisted assistant step in
	 * this conversation (`message.completed` → `payload.usage.inputTokens`), or
	 * null when the provider reported none. This is the measured number the
	 * per-step pressure check projects the next request from; the caller carries
	 * it forward so a second pass does not re-read the ledger for it.
	 */
	lastStepPromptTokens?: number | null;
	/**
	 * The turn-start estimator's measurement of the whole assembled prompt, in
	 * chars (system-prompt reserve + rendered context + history + operator
	 * message + {@link AssembleHomeContextOptions.extraPromptChars}). Published so
	 * the caller can re-check pressure after it appends to the prompt.
	 */
	promptCharsEstimate?: number;
	/** The per-step verdict this assembly pass measured. Observability only. */
	stepPressure?: StepPressure;
	/**
	 * Skills the operator named outright in this turn's message — the OS
	 * composer's `/skill <slug>` references — resolved against the org-readable
	 * library and fed through the shared act-time retrieval seam
	 * (`@tedix/context-core/skill-retrieval`) rather than a second injection
	 * path. An explicit reference outranks relevance; it does not bypass the
	 * lifecycle gate.
	 *
	 * `unresolved` carries references that resolved to nothing injectable so the
	 * turn can say so. Absent when the message referenced no skills, which is
	 * the overwhelmingly common case and leaves the prompt byte-identical.
	 */
	referencedSkills?: {
		matches: RetrievedSkillMatch[];
		unresolved: string[];
	};
	/**
	 * Which slow-changing inputs this pass served from the per-org cache
	 * (`context-cache.ts`). Stamped into `contextManifest.cache`; never
	 * rendered into the prompt. Absent when assembly ran without a cache.
	 */
	cache?: CacheTrace;
	/**
	 * The conversation's frozen tedi/app/workflow inventory (KernelDO storage),
	 * rendered in place of the live inventory so the stable prefix stays
	 * byte-identical across turns. Set by `runKernel` after assembly.
	 */
	inventorySnapshot?: HomeInventorySnapshot;
	/**
	 * What changed in the live inventory since {@link inventorySnapshot} was
	 * taken. Rendered after the conversation history; absent when nothing did.
	 */
	inventoryChangeNote?: string;
}

export interface AssembleHomeContextOptions {
	delegationAvailable?: boolean;
	descopeUserId?: string;
	/** Whether the authenticated caller holds Work read authorization (`tedis:read` / `mcp:work.read`). */
	canReadWorkItems?: boolean;
	/** Home conversation id — enables the bounded turn-history section. */
	conversationId?: string;
	/** Ledger message id of the current turn's already-persisted user
	 * message (persist-first ordering) — excluded from history so it is not
	 * duplicated alongside the operator message. */
	excludeMessageId?: string;
	/**
	 * Token budget for the assembled prompt (char/4 heuristic), measured
	 * against the window of the model that will actually serve this turn.
	 * Crossing COMPACTION_TRIGGER_RATIO of it folds the oldest turns into a
	 * checkpoint; only a prompt whose fixed sections still will not fit falls
	 * through to section truncation (history → facts → rationale).
	 *
	 * Defaults to {@link DEFAULT_MAX_PROMPT_TOKENS} (the Azure window minus the
	 * completion reserve). Callers on the Workers AI fallback lane must pass
	 * `maxPromptTokensForWindow(WORKERS_AI_CONTEXT_WINDOW_TOKENS)` — its window
	 * is 24 000 tokens, and an Azure-sized prompt would overflow it.
	 */
	maxPromptTokens?: number;
	/**
	 * Model seam for history compaction. When the assembled prompt approaches
	 * the budget, the oldest turns are folded into a checkpoint instead of
	 * being erased; this call produces its summary. Fail-soft: absent, empty,
	 * or throwing degrades to the deterministic extractive digest — the turn
	 * never fails and history is never silently emptied while it still fits.
	 */
	summarizeHistory?: HistorySummarizer;
	/**
	 * Fold on this pass regardless of what the estimator measures. Set by the
	 * caller's per-step re-check (`runKernel`) when the request it is about to
	 * send crossed the trigger after assembly measured it — the pass that
	 * detected the pressure ends without prompting, and this is the reload.
	 */
	forceCompaction?: boolean;
	/**
	 * Chars the caller will append to the prompt after assembly returns
	 * (hydrated attachment bodies). Counted by the estimator so the trigger
	 * measures the whole request, not the part assembly happens to own.
	 */
	extraPromptChars?: number;
	/**
	 * Override for the last persisted step's provider-reported prompt tokens.
	 * `undefined` reads it from the ledger rows this pass already loads;
	 * `null` states explicitly that the provider reported none (the caller then
	 * gets the `remeasure` verdict). Used by the caller's second pass so a
	 * reload does not re-derive a number it already holds.
	 */
	measuredPromptTokens?: number | null;
	/**
	 * The conversation's last persisted compaction checkpoint (KernelDO
	 * storage). Replayed in place of the messages it folded when it still
	 * lines up with the canonical history; otherwise ignored.
	 */
	previousHistoryCheckpoint?: KernelHistoryCheckpoint | null;
	/**
	 * Critical-path wait for the candidate-ranking wave, ms. Default
	 * {@link CONTEXT_RANKING_BUDGET_MS}; `0` skips the reranks (lexical
	 * orders, no Jev calls) for this turn.
	 */
	rankingBudgetMs?: number;
	/** Injectable epoch-ms clock for recent activity (tests). */
	now?: () => number;
	/** The current operator's message text, used for local context ranking. */
	operatorMessage?: string;
	/** Optional paid relevance ordering; never changes candidate eligibility. */
	candidateRanker?: ContextCandidateRanker;
	readPersonalCalendar?: (apps: App[]) => Promise<string>;
	/**
	 * Per-org TTL cache for the slow-changing inputs (roster, apps, workflow
	 * catalogue, priors, member row, workspace resources, capability-card
	 * pieces). Supplied by the org `KernelDO`; absent (tests, the inline
	 * fallback path) every read goes to D1 as before. Per-turn inputs —
	 * history, work items, facts, recall, conversation state, referenced
	 * skills, the selected document — are never cached.
	 */
	contextCache?: KernelContextCache;
}

export async function assembleHomeContext(
	db: DbClient,
	organizationId: string,
	opts?: AssembleHomeContextOptions,
): Promise<KernelContext> {
	const {
		descopeUserId,
		savedToday,
		peopleFactsPromise,
		cacheTrace,
		maxPromptTokens,
		extraPromptChars,
		operatorMessage,
		personalCalendarPromise,
		skillReferences,
		visibleTediRows,
		appRows,
		capabilityCards,
		workItemsResult,
		factRows,
		rationaleResult,
		workflowCatalog,
		member,
		historyRead,
		selectionPriors,
		messageFacts,
		conversationCapabilities,
		conversationArtifactPins,
		referencedSkillRows,
		referencedWorkItems,
		recentConversationRows,
		openWorkRequests,
		contextReadsMs,
		draftPreferencesPromise,
	} = await readHomeContextInputs(db, organizationId, opts);
	const referencedSkills = resolveReferencedSkills(
		skillReferences,
		referencedSkillRows,
		operatorMessage,
	);

	const cardByTediId = new Map(
		capabilityCards.map((card) => [card.tediId, card]),
	);
	const tedis: KernelContext["tedis"] = visibleTediRows.map((tedi) => {
		const capability = cardByTediId.get(tedi.id);
		const prior = selectionPriors.get(tedi.id);
		return {
			id: tedi.id,
			slug: tedi.slug,
			name: tedi.displayName || tedi.name || tedi.slug,
			scope: tedi.scope,
			ownerUserId: tedi.ownerUserId,
			...(tedi.runtimeKind ? { role: tedi.runtimeKind } : {}),
			...(tedi.status ? { status: tedi.status } : {}),
			...(capability ? { capability } : {}),
			...(prior
				? {
						selectionPrior: {
							successRate: prior.successRate,
							total: prior.total,
						},
					}
				: {}),
		};
	});

	const apps = kernelContextApps(appRows);

	const workItems = kernelContextWorkItems(workItemsResult);

	const blendedFacts = blendHomeMemoryFacts(
		organizationId,
		factRows,
		await peopleFactsPromise,
		messageFacts,
	);

	const rationale: KernelContext["rationale"] = rationaleResult.data.map(
		(record) => ({
			action: record.action,
			...(record.category ? { category: record.category } : {}),
			...(record.outcome ? { outcome: record.outcome } : {}),
		}),
	);

	const speaker: KernelContext["speaker"] =
		member?.status === "active"
			? {
					...(member.role ? { role: member.role } : {}),
					...(member.email ? { email: member.email } : {}),
					approvalAuthority: deriveApprovalAuthority(member.role),
				}
			: null;

	const {
		rankedWorkflows,
		rankedTedis,
		rankedFacts,
		rankedRationale,
		rankingMs,
		rankingTimedOut,
		rankingSkipped,
	} = await rankHomeContextCandidates(
		workflowCatalog,
		tedis,
		blendedFacts,
		rationale,
		operatorMessage,
		opts,
	);
	// Internal fact IDs are used solely to validate the permutation; the prompt
	// keeps its existing shape and only receives visible content and confidence.
	const facts: KernelContext["facts"] = rankedFacts.map(
		({ text, confidence }) => ({
			text,
			...(typeof confidence === "number" ? { confidence } : {}),
		}),
	);

	const preferences = await draftPreferencesPromise;
	if (preferences) facts.unshift({ text: preferences });

	const history = replayContextHistory(
		historyRead,
		opts?.previousHistoryCheckpoint,
	);
	const draftCtx: KernelContext = {
		...(member?.status === "active" && descopeUserId
			? { operatorUserId: descopeUserId }
			: {}),
		savedToday: await savedToday,
		personalCalendar: await personalCalendarPromise,
		delegationAvailable: opts?.delegationAvailable,
		...(cacheTrace ? { cache: cacheTrace } : {}),
		tedis: rankedTedis,
		apps,
		workflows: rankedWorkflows,
		conversationCapabilities,
		conversationArtifactPins,
		workItems,
		...(referencedWorkItems.length > 0 ? { referencedWorkItems } : {}),
		...(recentConversationRows
			? {
					recentConversations: recentConversationRows.map((row) => ({
						id: row.conversationId,
						title: row.title ?? null,
						lastMessageAt: row.lastMessageAt ?? null,
					})),
				}
			: {}),
		...(openWorkRequests ? { openWorkRequests } : {}),
		facts,
		rationale: rankedRationale,
		speaker,
		assemblyTimings: {
			contextReadsMs,
			rankingMs,
			rankingTimedOut,
			rankingSkipped,
		},
		...history,
		// On draftCtx deliberately, so `estimateContextChars` — which renders the
		// context — measures the injected procedure as part of the real prompt
		// and the compaction trigger fires against it like any other section.
		...(referencedSkills ? { referencedSkills } : {}),
	};

	return applyHomeContextBudget(
		draftCtx,
		maxPromptTokens,
		extraPromptChars,
		operatorMessage,
		historyRead,
		opts,
	);
}
