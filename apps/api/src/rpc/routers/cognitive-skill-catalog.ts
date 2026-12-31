/** CRUD and catalog read handlers for skills. */

import {
	listSkillSummariesByApp,
	listSkillSummariesByApps,
	listSkillsByApp,
} from "@tedix/db/queries/cognitive/skill-catalog";
import { deleteSkillEntry } from "@tedix/db/queries/cognitive/skill-crud";
import {
	getSkillEntry,
	getSkillEntryForMcp,
} from "@tedix/db/queries/cognitive/skill-lookups";
import { invalidateSkillCaches } from "../../services/skill-cache-invalidation";
import {
	listAllSkillsForOrg,
	listSkillPromotionCandidates,
} from "@tedix/db/queries/cognitive/skill-inventory";
import { moveSkillToFolder } from "@tedix/db/queries/cognitive/skill-folders";
import { listSkillUsers } from "@tedix/db/queries/cognitive/skill-users";
import { findSkillForTask } from "@tedix/db/queries/cognitive/skill-search";
import {
	readSkillToolRefs,
	skillDeclaresReadOnly,
} from "@tedix/api-contract/utils/skill-frontmatter";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import { listSkillRetrievalUtility } from "@tedix/db/queries/skill-retrieval-utility";
import { recordSkillUsageEvent } from "@tedix/db/queries/skill-usage";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import {
	AUTHZ,
	createScopeMiddleware,
	withPermission,
} from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import { getRequestOrganizationMembership } from "../org-membership";
import { compactPromotionCandidate } from "./cognitive-skill-promotion-projection";
import {
	resolveAppId,
	syncSkillScheduleProjection,
	validatedSkillSchedule,
} from "./cognitive-skill-shared";
import { authedSkills } from "./cognitive-shared";
import { skillConsentRows } from "./skill-tool-consent-review";
import { assertExpectedSkillRevision } from "./cognitive-skill-runs/shared";

export const skillsDelete = authedSkills.delete
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const existing = await getSkillEntry(context.db, input.id, orgId);
		if (!existing) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		await deleteSkillEntry(context.db, input.id, orgId);
		invalidateSkillCaches(context, orgId, "skill.deleted");
		return { success: true };
	});

export const skillsGet = authedSkills.get
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const entry = await getSkillEntry(context.db, input.id, orgId);
		if (!entry) return { entry: null };
		assertExpectedSkillRevision(input.expectedSkillRevision, entry.revision);
		await markRowsRead(context.db, orgId, "skill", [entry.id]);
		let toolStatuses;
		if (input.consentForTedi) {
			const member =
				context.authType === "user" && context.user?.sub
					? await getRequestOrganizationMembership(
							context,
							orgId,
							context.user.sub,
						)
					: null;
			if (member?.status !== "active")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"An active organization membership is required to read tool permissions",
				);
			toolStatuses = (
				await skillConsentRows(context, orgId, entry, input.consentForTedi)
			).map(({ namespace, method, status }) => ({ namespace, method, status }));
		}
		return {
			entry,
			toolStatuses,
			usedBy: await listSkillUsers(context.db, { orgId, skillId: entry.id }),
		};
	});

export const skillsGetRetrievalOutcomes = authedSkills.getRetrievalOutcomes
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const entry = await getSkillEntry(context.db, input.skillId, orgId);
		if (!entry) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		const now = Date.now();
		const { rows, truncated } = await listSkillRetrievalUtility(context.db, {
			organizationId: orgId,
			skillId: entry.id,
			tediId: context.tediId ?? undefined,
			from: new Date(now - 24 * 60 * 60 * 1000).toISOString(),
			to: new Date(now).toISOString(),
			limit: 50,
		});
		return {
			succeeded: rows.filter((row) => row.status === "success").length,
			failed: rows.filter((row) => row.status === "failure").length,
			unknown: rows.filter((row) => row.status === "unknown").length,
			truncated,
		};
	});

export const skillsMove = authedSkills.move
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const existing = await getSkillEntry(context.db, input.id, orgId);
		if (!existing) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		await moveSkillToFolder(context.db, orgId, input.id, input.folderPath);
		invalidateSkillCaches(context, orgId, "skill.moved");
		const entry = await getSkillEntry(context.db, input.id, orgId);
		if (!entry) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		await markRowsRead(context.db, orgId, "skill", [entry.id]);
		return { entry };
	});

/**
 * Summary projection for skill listings: a listing scan needs identity +
 * lifecycle + counters, not every row's full SKILL.md. `content` is required by SkillEntrySchema, so it becomes a marked preview
 * rather than being omitted — the marker points at read_skill so a truncated
 * body can never be mistaken for the real one. `files` is nullable and large;
 * summary nulls it. The frontmatter `tools` list is kept as `tools`.
 *
 * The marker names the SKILL, never a tool: `read_skill` is a tedi-runtime
 * native tool that is NOT mounted on tenant aggregates (a live tenant-gateway
 * call returns `Tool "read_skill" not found`), so pointing agents at it sent them
 * after a tool their surface does not have. Which lookup resolves a skill is
 * surface-dependent — on a tenant gateway it is `preview_skill({ id })` — so
 * the marker states the fact (this body is truncated) and leaves the caller to
 * use whatever fetch its own surface exposes.
 */
export function summarizeSkillEntry<
	T extends { content: string; files?: Record<string, string> | null },
>(entry: T): T & { tools?: string[]; declaresReadOnly?: true } {
	const preview = entry.content.slice(0, 280);
	// The frontmatter `tools` list usually sits past the preview cut, so it is
	// read before truncation; discovery returns these tools with the skill.
	const tools = readSkillToolRefs(entry.content);
	return {
		...entry,
		content:
			entry.content.length > 280
				? `${preview}…\n[summary view — truncated; fetch this skill by id or slug for the full SKILL.md]`
				: entry.content,
		files: null,
		...(tools.length > 0 ? { tools } : {}),
		...(skillDeclaresReadOnly(entry.content) ? { declaresReadOnly: true } : {}),
	};
}

export const skillsListByOrg = authedSkills.listByOrg
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		const domainId = input.domain
			? (
					await getOrCreateDomain(
						context.db,
						{ organizationId: orgId },
						input.domain,
					)
				).id
			: undefined;

		const page = await listAllSkillsForOrg(context.db, orgId, {
			summary: input.summary,
			limit: input.limit,
			offset: input.offset,
			visibility: input.visibility,
			appId: input.appId,
			lifecycleState: input.lifecycleState,
			excludeArchived: input.excludeArchived,
			excludeDrafts: input.excludeDrafts,
			catalogView: input.catalogView,
			excludeImprovements: input.excludeImprovements,
			improvementsOf: input.improvementsOf,
			query: input.query,
			folderPath: input.folderPath,
			recursive: input.recursive,
			domainId,
			tediId: input.tediId,
		});
		// Only a deliberate read or use should keep a draft alive.
		const marked = markRowsRead(
			context.db,
			orgId,
			"skill",
			page.entries
				.filter((entry) => entry.lifecycleState !== "draft")
				.map((entry) => entry.id),
		);
		// A 200-row page needs 14 sequential upserts; marks never fail the read,
		// so they need not hold the response (MCP discovery budgets this call).
		if (context.waitUntil) context.waitUntil(marked);
		else await marked;
		return {
			...page,
			entries: input.summary
				? page.entries.map(summarizeSkillEntry)
				: page.entries,
		};
	});

export const skillsFind = authedSkills.find
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const entries = await findSkillForTask(context.db, orgId, input.query, {
			tediId: input.tediId,
			appId: input.appId,
			limit: input.limit,
		});
		await markRowsRead(
			context.db,
			orgId,
			"skill",
			entries.map((entry) => entry.id),
		);
		// Compact by default (GATEWAY-UX skills polish): a broad find over a
		// 100-skill library returned every full SKILL.md — the skills-layer
		// twin of the includeParameters discovery problem. summary: false is
		// the explicit full-body opt-out.
		return {
			entries:
				input.summary === false ? entries : entries.map(summarizeSkillEntry),
		};
	});

export const skillsListByApp = authedSkills.listByApp
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const appId = await resolveAppId(context, input);
		if (!appId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Either appId or appSlug is required",
			);
		}

		if (input.summaryOnly) {
			const summaries = await listSkillSummariesByApp(
				context.db,
				orgId,
				appId,
				{
					limit: input.limit,
					tediId: input.tediId,
					lifecycleState: input.lifecycleState,
				},
			);
			await markRowsRead(
				context.db,
				orgId,
				"skill",
				summaries.map((summary) => summary.id),
			);
			return { skills: [], summaries };
		}

		const skills = await listSkillsByApp(context.db, orgId, appId, {
			limit: input.limit,
			tediId: input.tediId,
			lifecycleState: input.lifecycleState,
			slugs: input.slugs,
		});
		await markRowsRead(
			context.db,
			orgId,
			"skill",
			skills.map((skill) => skill.id),
		);
		return { skills };
	});

export const skillsListSummariesByApps = authedSkills.listSummariesByApps
	.use(withPermission("tedis:read"))
	// Two-plane by construction (lint:authz --strict is shrink-only, so a new
	// rbac-only procedure is a hard fail). Safe for the caller that motivated
	// this endpoint: hasRequiredScope() short-circuits true for service-binding
	// auth, which is how apps/mcp reaches apps/api.
	.use(createScopeMiddleware("tedis:read"))
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const byApp = await listSkillSummariesByApps(
			context.db,
			orgId,
			input.appIds,
			{
				limit: input.limit,
				tediId: input.tediId,
				lifecycleState: input.lifecycleState,
			},
		);
		await markRowsRead(
			context.db,
			orgId,
			"skill",
			[...byApp.values()].flat().map((summary) => summary.id),
		);
		return { summariesByApp: Object.fromEntries(byApp) };
	});

export const skillsListPromotionCandidates =
	authedSkills.listPromotionCandidates
		.use(AUTHZ.tedisRead)
		.use(withOrg)
		.handler(async ({ input, context }) => {
			const orgId = context.organizationId;
			const appId = await resolveAppId(context, input);
			const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
			const offset = Math.max(input.offset ?? 0, 0);
			const minSuccessCount = Math.max(input.minSuccessCount ?? 1, 0);
			const lifecycleStates =
				input.lifecycleStates?.length > 0
					? input.lifecycleStates
					: (["active", "proven"] as const);
			const { entries, total } = await listSkillPromotionCandidates(
				context.db,
				orgId,
				{
					appId: appId ?? undefined,
					tediId: input.tediId,
					lifecycleStates: [...lifecycleStates],
					minSuccessCount,
					limit,
					offset,
				},
			);
			await markRowsRead(
				context.db,
				orgId,
				"skill",
				entries.map((entry) => entry.id),
			);
			return {
				entries: entries.map(compactPromotionCandidate),
				total,
				limit,
				offset,
				minSuccessCount,
				lifecycleStates: [...lifecycleStates],
			};
		});

export const skillsGetForMcp = authedSkills.getForMcp
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		// A tedi reads skills as itself: its own private skills are readable
		// without restating its id, and it cannot read as another tedi.
		if (context.tediId && input.tediId && input.tediId !== context.tediId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A tedi can only read skills as itself",
			);
		}
		const entry = await getSkillEntryForMcp(context.db, orgId, {
			...input,
			tediId: input.tediId ?? context.tediId,
		});
		if (!entry)
			return {
				entry: null,
				hint: "No skill matched this lookup for the current caller. Call skills.list_skills_by_org with visibility set to 'org' and retry with the id of an entry whose tediId is null.",
			};
		if (
			entry.lifecycleState === "active" &&
			entry.id === input.ifActiveRevision?.id &&
			entry.revision === input.ifActiveRevision.revision
		)
			return { entry: null, unchanged: true as const };
		await markRowsRead(context.db, orgId, "skill", [entry.id]);
		return {
			entry,
			usedBy: await listSkillUsers(context.db, { orgId, skillId: entry.id }),
		};
	});

export const skillsUsage = authedSkills.usage
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		// Verify ownership before updating
		const existing = await getSkillEntry(context.db, input.id, orgId);
		if (!existing) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		// Canonical-slot protection: a direct self-report whose runId names an
		// existing skill_runs row is rejected inside recordSkillUsageEvent
		// (recorded=false, reason "run_reserved") so it can never pre-claim the
		// (runId, executionEpoch) slot and suppress the terminal workflow stamp
		// — including failure stamps. Workflow outcomes only enter the ledger
		// via recordSkillRunOutcome at the skill-runtime terminal CAS.
		const outcome = await recordSkillUsageEvent(context.db, {
			organizationId: orgId,
			tediId: input.tediId ?? existing.tediId,
			skillId: existing.id,
			source: "direct",
			success: input.success,
			runId: input.runId,
			error: input.error,
			durationMs: input.durationMs,
		});
		const updated = await getSkillEntry(context.db, input.id, orgId);
		if (updated) {
			await syncSkillScheduleProjection(
				context,
				updated,
				validatedSkillSchedule(updated.content, updated.tediId),
			);
		}
		return {
			success: true,
			recorded: outcome.recorded,
			runId: outcome.runId,
			promotionEligible: false,
		};
	});
