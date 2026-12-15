import type {
	RankSkillsInput,
	RankSkillsOutput,
} from "@tedix/api-contract/schemas/jev";
import { JEV_SKILL_RANKING_DEADLINE_MS } from "../jev-skill-ranking";
import type { PlatformClientRequest } from "./platform-client";

export interface SkillSearchEntry {
	id: string;
	title: string;
	slug?: string | null;
	summary?: string | null;
	description?: string | null;
	/** Full SKILL.md body. `skills/find` and `skills/listByOrg` return raw
	 * `skill_entries` rows, so the body rides along; the isolate's act-time
	 * retrieval corpus stores a capped excerpt of it. */
	content?: string | null;
	tags?: string[] | null;
	toolIds?: string[] | null;
	successCount?: number | null;
	failureCount?: number | null;
	lastUsedAt?: string | null;
	lifecycleState?: string | null;
	preconditions?: {
		requires?: string[];
		notWhen?: string[];
		validUntil?: string;
		staleSince?: string;
	} | null;
	appId?: string | null;
	/** Owning tedi (null/undefined = org-wide skill). Used by the isolate's
	 * skill-guidance block to inject ONLY tedi-owned skills. */
	tediId?: string | null;
	visibility?: string | null;
}

export interface SkillForMcpEntry {
	id: string;
	title: string;
	slug?: string | null;
	summary?: string | null;
	content?: string | null;
	description?: string | null;
	tags?: string[] | null;
	domain?: string | null;
	lifecycleState?: string | null;
	visibility?: string | null;
	tediId?: string | null;
	appId?: string | null;
	version?: number | null;
	files?: Record<string, string> | null;
	preconditions?: {
		requires?: string[];
		notWhen?: string[];
		validUntil?: string;
		staleSince?: string;
	} | null;
}

export interface RecordSkillParams {
	title: string;
	content: string;
	domain: string;
	summary?: string;
	tags?: string[];
	lifecycleState?: string;
	visibility?: "private" | "shared" | "org";
}

export interface ImproveSkillParams {
	id: string;
	content?: string;
	revisionReasoning?: string;
}

/** Service-bound discovery shortlist; the caller has already enforced scope. */
export interface DiscoveryRankingInput {
	query: string;
	candidates: Array<{
		id: string;
		kind: "tool" | "skill";
		description: string;
	}>;
	runId?: string;
}

export interface DiscoveryRankingOutput {
	rankedIds: string[] | null;
	usagePersistence: "not_dispatched" | "persisted" | "unknown" | "failed";
	executionAttempts: RankSkillsOutput["executionAttempts"];
}

export interface PlatformClientSkills {
	rankSkills?(
		input: Omit<RankSkillsInput, "tediId">,
		signal?: AbortSignal,
	): Promise<RankSkillsOutput>;
	rankDiscovery?(input: DiscoveryRankingInput): Promise<DiscoveryRankingOutput>;
	findSkills(
		query: string,
		limit?: number,
	): Promise<{ entries: SkillSearchEntry[] }>;
	/**
	 * List compact skill summaries for this tedi (tedi-scoped + org baseline).
	 * Used by the isolate to build the per-turn skill guidance block.
	 */
	listSkillsForTedi(params?: {
		limit?: number;
		lifecycleState?: string;
	}): Promise<{ entries: SkillSearchEntry[]; total: number }>;
	/**
	 * Fetch the full SKILL.md content for one skill by id or slug.
	 * Used by the isolate `read_skill` native tool.
	 */
	getSkillForMcp(params: {
		id?: string;
		slug?: string;
	}): Promise<{ entry: SkillForMcpEntry | null }>;
	recordSkill(
		params: RecordSkillParams,
	): Promise<{ entry: { id: string; title: string } }>;
	improveSkill(params: ImproveSkillParams): Promise<{ entry: { id: string } }>;
}

export const skillsMethods = {
	/**
	 * Trajectory mining (WS2): deterministic consolidation operator — mines
	 * recurring successful tool-call sequences from this tedi's evidence-linked
	 * rationale episodes into draft Skill Workshop proposals. Invoked from the
	 * skill-development cognitive cron fire; also exposed as the
	 * `mine_skill_candidates` MCP tool for manual runs.
	 */
	async mineSkillCandidates(
		this: PlatformClientRequest,
		params?: {
			windowDays?: number;
			minSupport?: number;
			maxProposals?: number;
			dryRun?: boolean;
		},
	): Promise<{
		episodesExamined: number;
		runsExamined: number;
		patterns: Array<{
			key: string;
			tools: string[];
			support: number;
			supportRunIds: string[];
		}>;
		proposed: Array<{ id: string; title: string }>;
		skipped: Array<{ key: string; reason: string; skillId: string }>;
	}> {
		return this.rpc("skills", "mineCandidates", {
			tediId: this.tediId,
			...params,
		});
	},

	async rankSkills(
		this: PlatformClientRequest,
		input: Omit<RankSkillsInput, "tediId">,
		signal?: AbortSignal,
	): Promise<RankSkillsOutput> {
		return this.rpc(
			"cognitiveRuntime",
			"rankSkills",
			{ ...input, tediId: this.tediId },
			JEV_SKILL_RANKING_DEADLINE_MS,
			undefined,
			{ signal },
		);
	},

	async rankDiscovery(
		this: PlatformClientRequest,
		input: DiscoveryRankingInput,
	): Promise<DiscoveryRankingOutput> {
		return this.rpc("cognitiveRuntime", "rankDiscovery", { ...input }, 6000);
	},

	async findSkills(
		this: PlatformClientRequest,
		query: string,
		limit = 5,
	): Promise<{ entries: SkillSearchEntry[] }> {
		return this.rpc("skills", "find", {
			query,
			tediId: this.tediId,
			limit,
		});
	},

	async listSkillsForTedi(
		this: PlatformClientRequest,
		params: { limit?: number; lifecycleState?: string } = {},
	): Promise<{ entries: SkillSearchEntry[]; total: number }> {
		return this.rpc("skills", "listByOrg", {
			tediId: this.tediId,
			limit: params.limit ?? 50,
			...(params.lifecycleState
				? { lifecycleState: params.lifecycleState }
				: {}),
		});
	},

	async getSkillForMcp(
		this: PlatformClientRequest,
		params: {
			id?: string;
			slug?: string;
		},
	): Promise<{ entry: SkillForMcpEntry | null }> {
		return this.rpc("skills", "getForMcp", {
			...(params.id ? { id: params.id } : {}),
			...(params.slug ? { slug: params.slug } : {}),
			// Readability is tedi-relative for BOTH selectors. Omitting this for
			// id-addressed reads made a tedi's own private skill look missing.
			tediId: this.tediId,
		});
	},

	async recordSkill(
		this: PlatformClientRequest,
		params: RecordSkillParams,
	): Promise<{ entry: { id: string; title: string } }> {
		return this.rpc("skills", "record", {
			tediId: this.tediId,
			title: params.title,
			content: params.content,
			domain: params.domain,
			summary: params.summary,
			tags: params.tags,
			...(params.lifecycleState
				? { lifecycleState: params.lifecycleState }
				: {}),
			...(params.visibility ? { visibility: params.visibility } : {}),
		});
	},

	async improveSkill(
		this: PlatformClientRequest,
		params: ImproveSkillParams,
	): Promise<{ entry: { id: string } }> {
		return this.rpc("skills", "improve", {
			id: params.id,
			content: params.content,
			revisionReasoning: params.revisionReasoning,
		});
	},
};
