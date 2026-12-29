import type {
	MemorySourceEvidence,
	SearchResult,
} from "@tedix/api-contract/schemas/memory-graph";
import type { RationaleRecord } from "@tedix/api-contract/schemas/rationale-records";
import type {
	EditTediCoreMemoryOutput,
	TediCoreMemory,
	TediCoreMemorySectionKey,
	TediMemoryNote,
	WriteTediMemoryNoteOutput,
} from "@tedix/api-contract/schemas/tedi-memory";
import type { TurnMemory } from "@tedix/api-contract/schemas/turn-memory";

export interface MemorySearchResult {
	results: Array<{
		factId: string;
		score: number;
		provenance?: SearchResult["provenance"];
		fact?: {
			id?: string;
			summary?: string;
			content?: string;
			confidence?: number;
			domain?: string;
			updatedAt?: string | null;
			metadata?: { verifyBeforeUse?: boolean; expiresAt?: string };
		};
	}>;
}

export interface RationaleChainResult {
	data: Array<{
		id: string;
		action: string;
		rationale: string;
		category: string;
		confidence: number;
		outcome: string | null;
		outcomeStatus: string;
		createdAt: string;
	}>;
}

export interface ContrastiveDecisionsResult {
	successes: Array<{
		action: string;
		rationale: string;
		outcome: string | null;
	}>;
	failures: Array<{
		action: string;
		rationale: string;
		outcome: string | null;
	}>;
}

export type RationaleBlameComponent =
	| "brain_fact"
	| "directive"
	| "skill"
	| "graph_edge"
	| "missing_skill";

export interface RationaleBlameEntry {
	component: RationaleBlameComponent;
	id?: string;
	contribution: "high" | "medium" | "low";
	reason: string;
}

export interface MemoryLearnParams {
	summary: string;
	content: string;
	factType: string;
	confidence: number;
	source?: string;
	sourceSessionId?: string;
	sourceUrl?: string;
	sourceHash?: string;
	topicKey?: string;
	memoryScope?: "org" | "tedi" | "kernel" | "session" | "graph";
	usePolicy?:
		| "can_use_as_instruction"
		| "can_use_as_evidence"
		| "requires_user_confirmation"
		| "do_not_inject_automatically";
	reviewStatus?:
		| "pending"
		| "confirmed"
		| "evidence_only"
		| "restricted"
		| "stale"
		| "disputed"
		| "rejected"
		| "superseded";
	tediId?: string | null;
	domains?: string[];
	metadata?: Record<string, unknown>;
	/** Request-only turn evidence for the memory-quality judgment; never stored. */
	sourceEvidence?: MemorySourceEvidence;
	priority?: "core" | "active" | "background";
	visibility?: "private" | "shared" | "org";
}
/** Span-checkable proof for a rationale outcome claim (WS1). */
export interface RationaleProofRef {
	kind: "run" | "tool_call" | "artifact" | "work_item";
	ref: string;
}

export interface CreateRationaleParams {
	/** Stable semantic key for retry-safe write-and-close episode projection. */
	idempotencyKey?: string;
	action: string;
	rationale: string;
	category?: string;
	confidence?: number;
	evidence?: Record<string, unknown>;
	/** Execution link (WS1): the runtime run this decision belongs to. */
	runId?: string;
	/** Execution link (WS1): the Work Item this decision serves. */
	workItemId?: string;
	/** Execution link (WS1): tool-call refs from the runtime event ledger. */
	toolCallRefs?: string[];
	outcomeStatus?: "success" | "failure" | "partial";
	outcome?: string;
}

export interface CompleteRationaleParams {
	id: string;
	outcome: string;
	outcomeStatus: "success" | "failure" | "partial";
	/**
	 * Span-checkable proof for a `success` claim (WS1). Without it the
	 * platform stores the completion as `unverified`, never `success`.
	 */
	proofRef?: RationaleProofRef;
	blameChain?: RationaleBlameEntry[];
}

export interface MemoryLearnResult {
	fact: {
		id: string;
		content: string;
		summary?: string | null;
		factType: string;
		confidence: number;
		tediId?: string | null;
		memoryScope?: "org" | "tedi" | "kernel" | "session" | "graph" | null;
		usePolicy?: string | null;
		reviewStatus?: string | null;
		archivedAt?: string | null;
		validTo?: string | null;
	};
	invalidated?: Array<{ factId: string; summary: string | null }>;
	deduplicated?: boolean;
}

export interface MemorySearchOptions {
	recordAccess?: false;
	/** The chat being answered; adds what was learned in chats its reader can open. */
	sessionKey?: string | null;
	/** Transport cap; a turn's recall passes its own budget. */
	timeoutMs?: number;
}

export interface PlatformClientMemory {
	memorySearch(
		query: string,
		limit?: number,
		options?: MemorySearchOptions,
	): Promise<MemorySearchResult>;
	getTurnMemory?(references: string[]): Promise<TurnMemory>;

	memoryLearn(params: MemoryLearnParams): Promise<MemoryLearnResult>;
	createRationaleRecord(
		params: CreateRationaleParams,
	): Promise<Pick<RationaleRecord, "id" | "outcomeStatus">>;
	getRationaleRecord(
		id: string,
	): Promise<Pick<RationaleRecord, "id" | "outcomeStatus">>;
	completeRationaleRecord(params: CompleteRationaleParams): Promise<unknown>;
	getRationaleChain(limit?: number): Promise<RationaleChainResult>;
	getContrastiveDecisions(
		category: string,
		limit?: number,
	): Promise<ContrastiveDecisionsResult>;
	/** This tedi's own core memory; the API refuses any other tedi's. */
	readTediCoreMemory(params: { tediId: string }): Promise<TediCoreMemory>;
	editTediCoreMemory(params: {
		tediId: string;
		section: TediCoreMemorySectionKey;
		mode: "replace" | "append";
		text: string;
		sessionKey?: string | null;
		origin?: "conversation" | "reflection";
	}): Promise<EditTediCoreMemoryOutput>;
	readTediMemoryNote(params: {
		tediId: string;
		name: string;
	}): Promise<TediMemoryNote>;
	writeTediMemoryNote(params: {
		tediId: string;
		name: string;
		description: string;
		content: string;
		sessionKey?: string | null;
		origin?: "conversation" | "reflection";
	}): Promise<WriteTediMemoryNoteOutput>;
	getDomains(): Promise<Map<string, string>>;
}
