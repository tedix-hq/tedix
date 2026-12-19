/** Skill Workshop proposal creation, trajectory mining, and portfolio balance. */

import { getSkillPortfolioBalance } from "@tedix/db/queries/skill-portfolio";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import {
	DEFAULT_MIN_SUPPORT as TRAJECTORY_DEFAULT_MIN_SUPPORT,
	mineToolSequencePatterns,
} from "@tedix/db/queries/trajectory-mining/patterns";
import {
	bindNativeTelemetryIdentities,
	composeTrajectorySkillProposal,
	filterNovelPatterns,
	filterPatternsWithCanonicalToolIds,
} from "@tedix/db/queries/trajectory-mining/proposals";
import {
	listLinkedSuccessfulEpisodes,
	listSkillsForTrajectoryDedupe,
	resolveToolNamesToAppToolIds,
} from "@tedix/db/queries/trajectory-mining/reads";
import { extractRunToolSequences } from "@tedix/db/queries/trajectory-mining/refs";
import type { SkillEntry } from "@tedix/db/schema/cognitive";
import { measureMiningPhase } from "../../lib/mining-phase-timing";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import { createSkillFromInput } from "./cognitive-skill-shared";
import { authedSkills } from "./cognitive-shared";

async function requireWorkshopTedi(
	context: BaseContext,
	orgId: string,
	tediId: string,
): Promise<void> {
	const tedi = await getTediByIdForOrganization(context.db, tediId, orgId);
	if (!tedi || tedi.status !== "active" || tedi.retiredAt) {
		throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	}
	if (context.tediId != null && context.tediId !== tediId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A tedi can only use Skill Workshop for itself",
		);
	}
}

export const skillsProposeWorkshop = authedSkills.proposeWorkshop
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const tediId = input.tediId ?? context.tediId;
		if (!tediId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"tediId is required to create a Skill Workshop proposal",
			);
		}
		await requireWorkshopTedi(context, orgId, tediId);
		const { entry } = await createSkillFromInput(context, orgId, {
			...input,
			tediId,
			visibility: input.visibility ?? "private",
			lifecycleState: "draft",
			revisionReasoning:
				input.revisionReasoning ?? "Created as a Skill Workshop proposal.",
		});
		return { entry };
	});

/**
 * Trajectory mining (trace↔skill coupling): deterministic consolidation
 * operator that mines recurring successful tool-call sequences from
 * evidence-linked rationale episodes and feeds them into the Skill Workshop
 * as tedi-scoped draft proposals. Detection is pure SQL/TS (no LLM); proposals
 * always carry toolIds + run evidence and never auto-apply — noisy
 * auto-generated skills are excluded by the support
 * floor (>=3 distinct proof-carrying runs), the dedupe gate, and the
 * disposer-separated apply_skill_proposal step (human/apikey, or a tedi
 * distinct from the proposal author — never the authoring identity).
 */
export interface MineTrajectoryCandidatesParams {
	orgId: string;
	tediId?: string;
	windowDays?: number;
	minSupport?: number;
	maxProposals?: number;
	dryRun?: boolean;
}

/**
 * Trajectory-mining core: mine recurring successful tool-call routines from
 * run-linked rationale episodes into draft skill proposals. Shared by the
 * `skills.mineCandidates` oRPC handler and the platform skill-scheduler's
 * skill-development re-attach (`apps/api/src/services/skill-scheduler.ts`) —
 * the consolidation operator that used to ride the `skill-development`
 * `onCronFire` DO cron and was orphaned when that loop became a skill-schedule.
 * With `dryRun` (or no `tediId`) it mines without proposing. Callers own
 * authorization: the oRPC handler gates on `tedis:update`; the scheduler runs
 * it as trusted internal work.
 */
export async function mineTrajectoryCandidates(
	context: BaseContext,
	params: MineTrajectoryCandidatesParams,
) {
	const { orgId, tediId } = params;
	const dryRun = params.dryRun === true;
	const windowDays = params.windowDays ?? 14;
	// Hard floor of 3 regardless of input — high-support patterns only.
	const minSupport = Math.max(
		params.minSupport ?? TRAJECTORY_DEFAULT_MIN_SUPPORT,
		TRAJECTORY_DEFAULT_MIN_SUPPORT,
	);
	const since = new Date(Date.now() - windowDays * 86_400_000).toISOString();
	const episodes = await measureMiningPhase(context, "mining.episodes", () =>
		listLinkedSuccessfulEpisodes(context.db, { orgId, tediId, since }),
	);
	const runs = extractRunToolSequences(episodes);
	const patterns = mineToolSequencePatterns(runs, { minSupport });
	const toolResolution = bindNativeTelemetryIdentities(
		await measureMiningPhase(context, "mining.tool_resolution", () =>
			resolveToolNamesToAppToolIds(
				context.db,
				patterns.flatMap((pattern) => pattern.tools),
			),
		),
	);
	const identityFiltered = filterPatternsWithCanonicalToolIds(
		patterns,
		toolResolution,
	);
	const existing = await measureMiningPhase(context, "mining.dedupe", () =>
		listSkillsForTrajectoryDedupe(context.db, orgId),
	);
	const { novel, skipped: duplicateSkips } = filterNovelPatterns(
		identityFiltered.resolved,
		existing,
		toolResolution.toolIdByName,
	);
	const proposed: SkillEntry[] = [];
	if (!dryRun && tediId) {
		const maxProposals = Math.min(params.maxProposals ?? 3, 10);
		for (const pattern of novel.slice(0, maxProposals)) {
			const draft = composeTrajectorySkillProposal(pattern, {
				toolIdByName: toolResolution.toolIdByName,
				minSupport,
			});
			const { entry } = await createSkillFromInput(context, orgId, {
				...draft,
				tediId,
				visibility: "private",
				lifecycleState: "draft",
			});
			proposed.push(entry);
		}
	}
	return {
		episodesExamined: episodes.length,
		runsExamined: runs.length,
		patterns: patterns.map((pattern) => ({
			key: pattern.key,
			tools: pattern.tools,
			support: pattern.support,
			supportRunIds: pattern.supportRunIds,
		})),
		proposed,
		skipped: [...identityFiltered.skipped, ...duplicateSkips],
	};
}

export const skillsMineCandidates = authedSkills.mineCandidates
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const tediId = input.tediId ?? context.tediId ?? undefined;
		if (input.dryRun !== true && !tediId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"tediId is required to create trajectory proposals (pass dryRun: true to mine without proposing)",
			);
		}
		if (tediId != null) await requireWorkshopTedi(context, orgId, tediId);
		return measureMiningPhase(context, "mining.total", () =>
			mineTrajectoryCandidates(context, {
				orgId,
				tediId,
				windowDays: input.windowDays,
				minSupport: input.minSupport,
				maxProposals: input.maxProposals,
				dryRun: input.dryRun === true,
			}),
		);
	});

export const skillsPortfolioBalance = authedSkills.portfolioBalance
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		return getSkillPortfolioBalance(context.db, orgId, {
			tediId: input.tediId,
		});
	});
