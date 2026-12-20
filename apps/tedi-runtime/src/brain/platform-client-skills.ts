import type {
	RankSkillsInput,
	RankSkillsOutput,
} from "@tedix/api-contract/schemas/jev";
import { JEV_SKILL_RANKING_DEADLINE_MS } from "../jev-skill-ranking";
import type { PlatformClientRequest } from "./platform-client";
import type {
	DiscoveryRankingInput,
	DiscoveryRankingOutput,
	ImproveSkillParams,
	RecordSkillParams,
	SkillForMcpEntry,
	SkillSearchEntry,
} from "./platform-client-skills-types";

export type {
	DiscoveryRankingInput,
	DiscoveryRankingOutput,
	ImproveSkillParams,
	PlatformClientSkills,
	RecordSkillParams,
	SkillForMcpEntry,
	SkillSearchEntry,
} from "./platform-client-skills-types";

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
