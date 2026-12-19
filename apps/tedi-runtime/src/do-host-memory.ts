import type { CompiledDirective } from "@tedix/context-core/compiler";
import type { RetrievedSkillMatch } from "@tedix/context-core/skill-retrieval-types";
import { Agent } from "agents";
import type { LlmClient } from "./brain/llm-client";
import type { SkillSearchEntry } from "./brain/platform-client-skills";
import type { MemoryRecallReport } from "./memory-recall";
import { cognitiveAddenda } from "./runtime-cognitive-stores";
import type { RecallHistory, RuntimeMemoryHost } from "./runtime-memory";
import {
	directivesPromptAddendum,
	ensureDirectivesLoaded,
	recordDirectiveInfluenceForTurn,
	recordDirectiveUsage,
} from "./runtime-memory-directives";
import {
	getObserverLlmClient,
	observerBeforeDispatch,
} from "./runtime-memory-observe";
import {
	brainDigestAddendum,
	buildAndCacheSkillGuidance,
	cacheRetrievalCorpus,
	ensureBrainDigestLoaded,
	ensureRetrievalCorpusLoaded,
	ensureSkillGuidanceLoaded,
	getRetrievalCorpusStore,
	getSkillGuidanceStore,
	recordSkillRetrieval,
	retrievedSkillsAddendum,
	skillGuidanceAddendum,
} from "./runtime-memory-recall";
import type { ActiveTurnBinding, State } from "./runtime-state";
import type { DoSkillGuidanceStore } from "./skill-guidance-store-do";
import type { DoSkillRetrievalCorpusStore } from "./skill-retrieval-corpus-store-do";

/** DO delegation for memory, skill context, and per-turn prompt addenda. */
export abstract class AgentTediDOMemoryMethods extends Agent<
	Cloudflare.Env,
	State
> {
	protected abstract memoryHost(): RuntimeMemoryHost;

	protected async ensureDirectivesLoaded(): Promise<void> {
		return ensureDirectivesLoaded.call(this.memoryHost());
	}

	protected async ensureBrainDigestLoaded(): Promise<void> {
		return ensureBrainDigestLoaded.call(this.memoryHost());
	}

	protected getSkillGuidanceStore(): DoSkillGuidanceStore {
		return getSkillGuidanceStore.call(this.memoryHost());
	}

	protected ensureSkillGuidanceLoaded(): void {
		return ensureSkillGuidanceLoaded.call(this.memoryHost());
	}

	protected async skillGuidanceAddendum(): Promise<string> {
		return skillGuidanceAddendum.call(this.memoryHost());
	}

	protected getRetrievalCorpusStore(): DoSkillRetrievalCorpusStore {
		return getRetrievalCorpusStore.call(this.memoryHost());
	}

	protected ensureRetrievalCorpusLoaded(): void {
		return ensureRetrievalCorpusLoaded.call(this.memoryHost());
	}

	protected cacheRetrievalCorpus(entries: SkillSearchEntry[]): void {
		return cacheRetrievalCorpus.call(this.memoryHost(), entries);
	}

	protected async retrievedSkillsAddendum(
		userText: string,
		telemetryBinding?: ActiveTurnBinding | null,
	): Promise<string> {
		return retrievedSkillsAddendum.call(
			this.memoryHost(),
			userText,
			telemetryBinding,
		);
	}

	protected async recordSkillRetrieval(
		matches: RetrievedSkillMatch[],
		binding?: ActiveTurnBinding | null,
	): Promise<void> {
		return recordSkillRetrieval.call(this.memoryHost(), matches, binding);
	}

	protected async buildAndCacheSkillGuidance(
		admittedRunId?: string,
	): Promise<string | null> {
		return buildAndCacheSkillGuidance.call(this.memoryHost(), admittedRunId);
	}

	protected observerBeforeDispatch(
		admittedRunId?: string,
		cancellationRunId = admittedRunId,
		onDispatchReady?: () => void,
	): () => void {
		return observerBeforeDispatch.call(
			this.memoryHost(),
			admittedRunId,
			cancellationRunId,
			onDispatchReady,
		);
	}

	protected getObserverLlmClient(
		admittedRunId?: string,
		cancellationRunId = admittedRunId,
	): LlmClient {
		return getObserverLlmClient.call(
			this.memoryHost(),
			admittedRunId,
			cancellationRunId,
		);
	}

	protected async directivesPromptAddendum(
		userText: string,
		telemetryBinding?: ActiveTurnBinding | null,
		learningDisabled?: boolean,
	): Promise<string> {
		return directivesPromptAddendum.call(
			this.memoryHost(),
			userText,
			telemetryBinding,
			learningDisabled,
		);
	}

	protected async brainDigestAddendum(
		userText: string,
		onRecall?: (report: MemoryRecallReport) => void,
		sessionKey?: string | null,
		learningDisabled?: boolean,
		homeWorkOrder?: boolean,
		history?: RecallHistory,
	): Promise<string> {
		return brainDigestAddendum.call(
			this.memoryHost(),
			userText,
			onRecall,
			sessionKey,
			learningDisabled,
			homeWorkOrder,
			history,
		);
	}

	protected async cognitiveAddenda(
		sessionKey: string | null | undefined,
		userText: string,
		telemetryBinding?: ActiveTurnBinding | null,
		learningDisabled?: boolean,
		homeWorkOrder?: boolean,
		personChat?: boolean,
		history?: RecallHistory,
	): Promise<string> {
		return cognitiveAddenda.call(
			this.memoryHost(),
			sessionKey,
			userText,
			telemetryBinding,
			learningDisabled,
			homeWorkOrder,
			personChat,
			history,
		);
	}

	protected async recordDirectiveUsage(
		matches: Array<{ directive: CompiledDirective }>,
		binding?: ActiveTurnBinding | null,
	): Promise<void> {
		return recordDirectiveUsage.call(this.memoryHost(), matches, binding);
	}

	protected async recordDirectiveInfluenceForTurn(
		assistantText: string,
		binding?: ActiveTurnBinding | null,
	): Promise<void> {
		return recordDirectiveInfluenceForTurn.call(
			this.memoryHost(),
			assistantText,
			binding,
		);
	}
}
