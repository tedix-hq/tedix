import type { TurnMemory } from "@tedix/api-contract/schemas/turn-memory";
import type {
	EditTediCoreMemoryOutput,
	TediCoreMemory,
	TediMemoryNote,
	WriteTediMemoryNoteOutput,
	TediCoreMemorySectionKey,
} from "@tedix/api-contract/schemas/tedi-memory";
import type { MemorySourceEvidence } from "@tedix/api-contract/schemas/memory-graph";
import type { SearchResult } from "@tedix/api-contract/schemas/memory-graph";
import type { RationaleRecord } from "@tedix/api-contract/schemas/rationale-records";
import type { PlatformClientRequest } from "./platform-client";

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
		origin?: "conversation" | "reflection";
	}): Promise<WriteTediMemoryNoteOutput>;
	getDomains(): Promise<Map<string, string>>;
}

export const memoryMethods = {
	async getTurnMemory(
		this: PlatformClientRequest,
		references: string[],
	): Promise<TurnMemory> {
		// A read: retry once when the database is briefly overloaded, so the
		// turn keeps its task state.
		return this.rpc(
			"cognitiveRuntime",
			"getTurnMemory",
			{ tediId: this.tediId, references },
			undefined,
			[503],
		);
	},

	async memorySearch(
		this: PlatformClientRequest,
		query: string,
		limit = 5,
		options?: MemorySearchOptions,
	): Promise<MemorySearchResult> {
		return this.rpc(
			"memoryGraph",
			"search",
			{
				...(options?.recordAccess === false
					? { recordAccess: false as const }
					: {}),
				query,
				tediId: this.tediId,
				topK: limit,
				minConfidence: 0.3,
				includeRelated: false,
			},
			options?.timeoutMs,
		);
	},

	async memoryLearn(
		this: PlatformClientRequest,
		params: MemoryLearnParams,
	): Promise<MemoryLearnResult> {
		const tediId =
			params.tediId === null || params.memoryScope === "org"
				? undefined
				: (params.tediId ?? this.tediId);
		const sourceSessionId =
			params.sourceSessionId ?? this.episodeTrace ?? undefined;
		const metadata = {
			...params.metadata,
			...(this.episodeTrace ? { sourceTraceId: this.episodeTrace } : {}),
			...(params.memoryScope ? { memoryScope: params.memoryScope } : {}),
			...(params.usePolicy ? { usePolicy: params.usePolicy } : {}),
			...(params.reviewStatus ? { reviewStatus: params.reviewStatus } : {}),
			...(params.topicKey ? { topicKey: params.topicKey } : {}),
		};
		return this.rpc<MemoryLearnResult>("memoryGraph", "learn", {
			content: params.content,
			summary: params.summary,
			domain: params.domains?.[0] || "observations",
			factType: params.factType,
			...(tediId ? { tediId } : {}),
			confidence: params.confidence,
			source: params.source,
			...(sourceSessionId ? { sourceSessionId } : {}),
			...(params.sourceUrl ? { sourceUrl: params.sourceUrl } : {}),
			...(params.sourceHash ? { sourceHash: params.sourceHash } : {}),
			...(params.topicKey ? { topicKey: params.topicKey } : {}),
			...(params.memoryScope ? { memoryScope: params.memoryScope } : {}),
			...(params.usePolicy ? { usePolicy: params.usePolicy } : {}),
			...(params.reviewStatus ? { reviewStatus: params.reviewStatus } : {}),
			...(Object.keys(metadata).length > 0 ? { metadata } : {}),
			...(params.sourceEvidence
				? { sourceEvidence: params.sourceEvidence }
				: {}),
			...(params.priority ? { priority: params.priority } : {}),
			...(params.visibility ? { visibility: params.visibility } : {}),
		});
	},

	async getRationaleChain(
		this: PlatformClientRequest,
		limit = 20,
	): Promise<RationaleChainResult> {
		return this.rpc("rationaleRecords", "chain", {
			tediId: this.tediId,
			limit,
		});
	},

	async getContrastiveDecisions(
		this: PlatformClientRequest,
		category: string,
		limit = 10,
	): Promise<ContrastiveDecisionsResult> {
		const result = await this.getRationaleChain(limit);
		const records = result.data || [];
		const filtered = records.filter((r) => r.category === category);

		const successes = filtered
			.filter((r) => r.outcomeStatus === "success")
			.map((r) => ({
				action: r.action,
				rationale: r.rationale,
				outcome: r.outcome,
			}));

		const failures = filtered
			.filter((r) => r.outcomeStatus === "failure")
			.map((r) => ({
				action: r.action,
				rationale: r.rationale,
				outcome: r.outcome,
			}));

		return { successes, failures };
	},

	async readTediCoreMemory(
		this: PlatformClientRequest,
		params: {
			tediId: string;
		},
	): Promise<TediCoreMemory> {
		return this.rpc("tediMemory", "readCore", params, undefined, [503]);
	},

	async editTediCoreMemory(
		this: PlatformClientRequest,
		params: {
			tediId: string;
			section: TediCoreMemorySectionKey;
			mode: "replace" | "append";
			text: string;
			origin?: "conversation" | "reflection";
		},
	): Promise<EditTediCoreMemoryOutput> {
		return this.rpc("tediMemory", "editCore", params);
	},

	async readTediMemoryNote(
		this: PlatformClientRequest,
		params: {
			tediId: string;
			name: string;
		},
	): Promise<TediMemoryNote> {
		return this.rpc("tediMemory", "readNote", params);
	},

	async writeTediMemoryNote(
		this: PlatformClientRequest,
		params: {
			tediId: string;
			name: string;
			description: string;
			content: string;
			origin?: "conversation" | "reflection";
		},
	): Promise<WriteTediMemoryNoteOutput> {
		return this.rpc("tediMemory", "writeNote", params);
	},

	async getRationaleRecord(
		this: PlatformClientRequest,
		id: string,
	): Promise<Pick<RationaleRecord, "id" | "outcomeStatus">> {
		return this.rpc("rationaleRecords", "getById", { id });
	},

	async createRationaleRecord(
		this: PlatformClientRequest,
		params: CreateRationaleParams,
	): Promise<Pick<RationaleRecord, "id" | "outcomeStatus">> {
		if (!this.organizationId)
			throw new Error("organizationId required for createRationaleRecord");
		return this.rpc("rationaleRecords", "create", {
			tediId: this.tediId,
			orgId: this.organizationId,
			...(params.idempotencyKey
				? { idempotencyKey: params.idempotencyKey }
				: {}),
			action: params.action,
			rationale: params.rationale,
			category: params.category || "custom",
			confidence: params.confidence ?? 0.7,
			evidence: {
				...params.evidence,
				...(this.episodeTrace ? { traceId: this.episodeTrace } : {}),
			},
			// WS1 execution links — required by the platform write path.
			...(params.runId ? { runId: params.runId } : {}),
			...(params.workItemId ? { workItemId: params.workItemId } : {}),
			...(params.toolCallRefs?.length
				? { toolCallRefs: params.toolCallRefs }
				: {}),
			...(params.outcomeStatus
				? {
						outcomeStatus: params.outcomeStatus,
						outcome: params.outcome ?? params.rationale,
					}
				: {}),
		});
	},

	async completeRationaleRecord(
		this: PlatformClientRequest,
		params: CompleteRationaleParams,
	): Promise<unknown> {
		return this.rpc("rationaleRecords", "complete", {
			id: params.id,
			outcome: params.outcome,
			outcomeStatus: params.outcomeStatus,
			...(params.proofRef ? { proofRef: params.proofRef } : {}),
			...(params.blameChain?.length ? { blameChain: params.blameChain } : {}),
		});
	},

	async getDomains(this: PlatformClientRequest): Promise<Map<string, string>> {
		const result = await this.rpc<{
			domains: Array<{ id: string; name: string }>;
		}>("memoryGraph", "listDomains", { tediId: this.tediId });
		const map = new Map<string, string>();
		for (const d of result.domains ?? []) {
			map.set(d.id, d.name);
		}
		return map;
	},
};
