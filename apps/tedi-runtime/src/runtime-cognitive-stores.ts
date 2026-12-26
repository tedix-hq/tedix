import { DoBrainDigestStore } from "./brain-digest-store-do";
import { DoCrystallizationStateStore } from "./crystallization-store-do";
import { DoDirectiveStore } from "./directive-store-do";
import { DoRationaleStateStore } from "./rationale-store-do";
import { DoWorkItemPromotionStore } from "./work-item-promotion-store-do";
import { type RetrievableSkill } from "@tedix/context-core/skill-retrieval-types";
import type { SkillSearchEntry } from "./brain/platform-client-skills";
import { composeCognitiveAddenda } from "./cognitive-addenda";
import { logTediSourceFailure } from "./context-failure-log";
import type { ActiveTurnBinding } from "./runtime-state";
import { type MemoryRecallReport } from "./memory-recall";
import { TEDI_CONTEXT_WINDOW_TOKENS } from "./model-input-budget";
import { personChatMemoryAddendum } from "./person-chat-recall";
import {
	buildRetrievalCorpus,
	parseSkillRetrievalKnobs,
} from "./skill-retrieval-corpus-store-do";
import type { RecallHistory, RuntimeMemoryHost } from "./runtime-memory";
import type { AgentTediDO } from "./do";
import {
	renderSkillGuidance,
	retrievedSkillsAddendum,
} from "./runtime-memory-recall";

export const runtimeCognitiveStores = {
	getRationaleStore(parent: AgentTediDO): DoRationaleStateStore {
		if (!parent["rationaleStore"]) {
			parent["rationaleStore"] = new DoRationaleStateStore(
				parent["getSqlRunner"](),
			);
		}
		return parent["rationaleStore"];
	},
	getCrystallizationStore(parent: AgentTediDO): DoCrystallizationStateStore {
		if (!parent["crystallizationStore"]) {
			parent["crystallizationStore"] = new DoCrystallizationStateStore(
				parent["getSqlRunner"](),
			);
		}
		return parent["crystallizationStore"];
	},
	getWorkItemPromotionStore(parent: AgentTediDO): DoWorkItemPromotionStore {
		if (!parent["workItemPromotionStore"]) {
			parent["workItemPromotionStore"] = new DoWorkItemPromotionStore(
				parent["getSqlRunner"](),
			);
		}
		return parent["workItemPromotionStore"];
	},
	getDirectiveStore(parent: AgentTediDO): DoDirectiveStore {
		if (!parent["directiveStore"]) {
			parent["directiveStore"] = new DoDirectiveStore(parent["getSqlRunner"]());
		}
		return parent["directiveStore"];
	},
	getBrainDigestStore(parent: AgentTediDO): DoBrainDigestStore {
		if (!parent["brainDigestStore"]) {
			parent["brainDigestStore"] = new DoBrainDigestStore(
				parent["getSqlRunner"](),
			);
		}
		return parent["brainDigestStore"];
	},
};

/**
 * Stamp which long-term memory facts were recalled into this turn's prompt as
 * a `context.injected` event, so the run detail can show "Memory used".
 * Fail-soft: a telemetry failure never breaks the turn.
 */
async function recordMemoryRecall(
	host: RuntimeMemoryHost,
	factIds: string[],
	binding?: ActiveTurnBinding | null,
): Promise<void> {
	const ctx = await host.resolveTurnTelemetry({ binding });
	if (!ctx) return;
	const createdAt = new Date().toISOString();
	await host.eventOutbox.publish({
		id: `${ctx.runId}:memory-recall:${createdAt}`,
		tediId: ctx.tediId,
		kind: "context.injected",
		conversationId: ctx.conversationId,
		runId: ctx.runId,
		payload: {
			source: "memory-recall",
			phase: "pre-turn-injection",
			matched: factIds.length,
			factIds,
		},
		runtime: { backend: "cloudflare-agents" },
		createdAt,
	});
}

/**
 * Combined cognitive system-prompt addenda for one turn: the SELECTIVE
 * compiled-directive block (matched against this turn's user text) plus the
 * unconditional brain-digest block plus skill guidance plus the act-time
 * retrieved-skills block (top-K proven procedures matched against this
 * turn's task — {@link retrievedSkillsAddendum}).
 *
 * Shared by ALL turn families — native Pi `beforeTurn` (WS/mesh), the
 * facet-routed Tedix OS SSE chat path, and the durable workflow facet turn
 * (`prepareMcpFacetTurn`). Before this helper, ONLY `beforeTurn` injected
 * these, so the Tedix OS/SSE/workflow paths never saw compiled directives or the
 * brain digest at all — the tedi's compiled learning was invisible on its
 * primary product path (and on the benchmark drive-turn path, which is how
 * the gap was discovered: zero `context.injected` events fleet-wide).
 *
 * `sessionKey` is FIRST and required because it decides whether the tedi's
 * accumulated belief may enter this turn at all: an `evidence:judge:*` turn
 * is a BLIND VERIFICATION turn and gets nothing (see
 * {@link composeCognitiveAddenda} / `isBlindVerificationSession`). Every
 * other session key is unaffected.
 *
 * `telemetryBinding` carries (platform, conversationId, runId) for the
 * `context.injected` ledger event on paths that don't maintain
 * `this.activeTurnBinding`. Fail-soft: addenda failures never break a turn.
 */
export async function cognitiveAddenda(
	this: RuntimeMemoryHost,
	sessionKey: string | null | undefined,
	userText: string,
	telemetryBinding?: ActiveTurnBinding | null,
	learningDisabled?: boolean,
	/** Set by the API on the turn; see `isHomeWorkOrderTurn`. */
	homeWorkOrder = false,
	/** A signed-in person sent this message in the chat; see `person-chat-recall.ts`. */
	personChat = false,
	history: RecallHistory = "conversation",
): Promise<string> {
	let memoryRecall: MemoryRecallReport | null = null;
	const recalledFactIds: string[] = [];
	const noteRecall = (report: MemoryRecallReport) => {
		memoryRecall = report;
		recalledFactIds.push(...report.factIds);
	};
	let readOnlyCatalog: Promise<SkillSearchEntry[] | null> | undefined;
	let readOnlyCorpus: RetrievableSkill[] | undefined;
	const catalogForTurn = () =>
		(readOnlyCatalog ??= (async () => {
			try {
				const platform = await this.getPlatformClient();
				if (!platform) return null;
				const entries =
					(await platform.listSkillsForTedi({ limit: 50 })).entries ?? [];
				readOnlyCorpus = buildRetrievalCorpus(entries);
				return entries;
			} catch (error) {
				logTediSourceFailure("skill_guidance", "build", error);
				return null;
			}
		})());
	const restrictedGuidance = async () => {
		this.ensureSkillGuidanceLoaded();
		const build = async () => {
			const entries = await catalogForTurn();
			return entries === null
				? null
				: renderSkillGuidance(entries, this.state.tediId);
		};
		return this.skillGuidanceGate
			? this.skillGuidanceGate.readOnlyTextForTurn(
					this.skillGuidanceText ?? "",
					build,
				)
			: this.skillGuidanceText || (await build()) || "";
	};
	const restrictedRetrieval = async () => {
		if (
			parseSkillRetrievalKnobs(
				this.env as {
					TEDI_SKILL_RETRIEVAL_TOP_K?: string;
					TEDI_SKILL_RETRIEVAL_MIN_OVERLAP?: string;
				},
			).topK <= 0
		)
			return "";
		this.ensureRetrievalCorpusLoaded();
		let corpus = readOnlyCorpus ?? this.retrievalCorpus;
		if (corpus === null && !this.retrievalCorpusWarmAttempted) {
			// A failed guidance read leaves the ordinary retrieval warmer eligible.
			readOnlyCatalog = undefined;
			await catalogForTurn();
			corpus = readOnlyCorpus ?? null;
		}
		return retrievedSkillsAddendum.call(
			this,
			userText,
			telemetryBinding,
			corpus,
		);
	};
	const addenda = await composeCognitiveAddenda({
		sessionKey,
		runId: telemetryBinding?.runId ?? this.activeTurnBinding?.runId ?? null,
		homeWorkOrder,
		// Report cognitive addenda against the shared configured context window.
		contextWindowTokens: TEDI_CONTEXT_WINDOW_TOKENS,
		sources: {
			directives: () =>
				this.directivesPromptAddendum(
					userText,
					telemetryBinding,
					learningDisabled,
				),
			brainDigest: () =>
				personChat && history === "conversation"
					? personChatMemoryAddendum.call(this, {
							userText,
							sessionKey,
							learningDisabled,
							onRecall: noteRecall,
						})
					: this.brainDigestAddendum(
							userText,
							noteRecall,
							sessionKey,
							learningDisabled,
							homeWorkOrder,
							history,
						),
			// Cached block into this turn, rebuild behind it (and one blocking
			// build on a cold cache) — see {@link skillGuidanceAddendum}.
			skillGuidance: async () => {
				if (history === "workspace_guest") return "";
				const guidance = await (learningDisabled
					? restrictedGuidance()
					: this.skillGuidanceAddendum());
				// Keep the corpus warm for retrieval. Scheduled tasks carry their
				// own instructions and can discover further skills in Code Mode.
				return history === "maintenance" ? "" : guidance;
			},
			// Act-time top-K skill retrieval matched against this turn's task
			// (AWM/Memp retrieve leg). Runs AFTER skillGuidance in the compose
			// order, so a cold-start guidance build has already warmed the corpus.
			retrievedSkills: () =>
				history === "workspace_guest"
					? retrievedSkillsAddendum.call(
							this,
							userText,
							telemetryBinding,
							undefined,
							true,
						)
					: learningDisabled
						? restrictedRetrieval()
						: this.retrievedSkillsAddendum(userText, telemetryBinding),
		},
		// Same event as the default sink, plus whether recall was skipped,
		// timed out or completed (null when the brain digest was withheld).
		onComposition: (report) =>
			console.log({ event: "tedi.context.addenda", ...report, memoryRecall }),
	});
	if (recalledFactIds.length > 0)
		void recordMemoryRecall(
			this,
			[...new Set(recalledFactIds)],
			telemetryBinding ?? this.activeTurnBinding,
		).catch((err) => logTediSourceFailure("memory_recall", "record", err));
	return addenda;
}
