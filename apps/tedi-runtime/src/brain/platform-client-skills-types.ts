import type {
	RankSkillsInput,
	RankSkillsOutput,
} from "@tedix/api-contract/schemas/jev";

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
