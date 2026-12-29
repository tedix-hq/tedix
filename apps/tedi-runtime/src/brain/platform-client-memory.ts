import { chatSessionKey } from "@tedix/api-contract/utils/runtime-identity";
import type { RationaleRecord } from "@tedix/api-contract/schemas/rationale-records";
import type {
	EditTediCoreMemoryOutput,
	TediCoreMemory,
	TediCoreMemorySectionKey,
	TediMemoryNote,
	WriteTediMemoryNoteOutput,
} from "@tedix/api-contract/schemas/tedi-memory";
import type { TurnMemory } from "@tedix/api-contract/schemas/turn-memory";
import type { PlatformClientRequest } from "./platform-client";
import type {
	CompleteRationaleParams,
	ContrastiveDecisionsResult,
	CreateRationaleParams,
	MemoryLearnParams,
	MemoryLearnResult,
	MemorySearchOptions,
	MemorySearchResult,
	RationaleChainResult,
} from "./platform-client-memory-types";

export type {
	CompleteRationaleParams,
	ContrastiveDecisionsResult,
	CreateRationaleParams,
	MemoryLearnParams,
	MemoryLearnResult,
	MemorySearchOptions,
	MemorySearchResult,
	PlatformClientMemory,
	RationaleChainResult,
} from "./platform-client-memory-types";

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
			undefined,
			{ chatSession: chatSessionKey(options?.sessionKey) },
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
		{
			sessionKey,
			...params
		}: {
			sessionKey?: string | null;
			tediId: string;
			section: TediCoreMemorySectionKey;
			mode: "replace" | "append";
			text: string;
			origin?: "conversation" | "reflection";
		},
	): Promise<EditTediCoreMemoryOutput> {
		return this.rpc("tediMemory", "editCore", params, undefined, undefined, {
			chatSession: chatSessionKey(sessionKey),
		});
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
		{
			sessionKey,
			...params
		}: {
			sessionKey?: string | null;
			tediId: string;
			name: string;
			description: string;
			content: string;
			origin?: "conversation" | "reflection";
		},
	): Promise<WriteTediMemoryNoteOutput> {
		return this.rpc("tediMemory", "writeNote", params, undefined, undefined, {
			chatSession: chatSessionKey(sessionKey),
		});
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
