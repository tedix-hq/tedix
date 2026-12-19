import * as z from "zod";

const KnowledgeMarketTediSchema = z.object({
	tediId: z.string(),
	/** Non-archived skills this tedi owns (inventory context for repute). */
	ownedSkills: z.number(),
	/** This tedi's own executions in the window, split by skill origin. */
	executions: z.object({
		total: z.number(),
		self: z.number(),
		commons: z.number(),
		peer: z.number(),
	}),
	repute: z.object({
		/** Distinct owned skills executed by at least one OTHER tedi. */
		skillsUsedByOthers: z.number(),
		executionsByOthers: z.number(),
		distinctConsumers: z.number(),
		/** Cross-tedi citations of this tedi's facts (scope-proxy — see caveats). */
		factCitationsByOthers: z.number(),
		distinctFactCiters: z.number(),
	}),
	reciprocity: z.object({
		/** Executions of this tedi's skills by peers (selling). */
		given: z.number(),
		/** This tedi's executions of peers' skills (buying); commons excluded. */
		received: z.number(),
		/** (given − received) / (given + received); null when both are 0. */
		balance: z.number().nullable(),
		flag: z.enum(["balanced", "all_sell", "all_buy", "inactive"]),
	}),
	localness: z.object({
		selfShare: z.number().nullable(),
		commonsShare: z.number().nullable(),
		peerShare: z.number().nullable(),
		/** High self-share + zero commons-share above the execution floor. */
		flag: z.boolean(),
	}),
	/** Skill-market isolate: no consumers, no peer use, no commons use. */
	isolate: z.boolean(),
});

export const KnowledgeMarketReportSchema = z.object({
	orgId: z.string(),
	window: z.object({
		days: z.number(),
		since: z.string(),
		generatedAt: z.string(),
	}),
	orgRollup: z.object({
		totalSkillExecutions: z.number(),
		tediActorExecutions: z.number(),
		/** Share of tedi-actor executions that are NOT self-owned. */
		crossUseShare: z.number().nullable(),
		/** Share of commons (org-scoped) skills with ≥1 execution in window. */
		commonsUtilization: z.number().nullable(),
		commons: z.object({
			totalSkills: z.number(),
			usedSkills: z.number(),
			deadSkills: z.number(),
		}),
		isolates: z.array(z.string()),
		pairFlows: z.array(
			z.object({
				ownerTediId: z.string(),
				userTediId: z.string(),
				executions: z.number(),
				distinctSkills: z.number(),
				oneWay: z.boolean(),
			}),
		),
	}),
	tedis: z.array(KnowledgeMarketTediSchema),
	/** Honest method caveats (provenance proxies, truncation) — always read. */
	caveats: z.array(z.string()),
});
