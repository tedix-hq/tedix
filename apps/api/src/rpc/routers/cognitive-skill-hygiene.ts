/** Low-quality skill audit and unused-draft TTL handlers. */

import { updateSkillEntry } from "@tedix/db/queries/cognitive/skill-crud";
import { getSkillEntryForMcp } from "@tedix/db/queries/cognitive/skill-lookups";
import { invalidateSkillCaches } from "../../services/skill-cache-invalidation";
import { auditLowQualitySkills } from "@tedix/db/queries/cognitive/skill-quality";
import {
	listSkillUsers,
	skillUsersBlockingArchive,
} from "@tedix/db/queries/cognitive/skill-users";
import { sweepExpiredDraftSkills } from "@tedix/db/queries/skill-draft-sweep";
import {
	getReadMarkDates,
	unusedReportNote,
} from "@tedix/db/queries/read-marks";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import { requireOwnerAdminWorkItemAuthor } from "./work-items/access-guards";
import { resolveAppId } from "./cognitive-skill-shared";
import { authedSkills } from "./cognitive-shared";

export const skillsAuditLowQuality = authedSkills.auditLowQuality
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		if (input.archive && !input.slug && !input.confirmBulkArchive) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"archive=true requires slug or confirmBulkArchive=true",
			);
		}
		const ownership = input.ownership ?? "all";
		if (ownership === "baseline" && input.tediId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"tediId cannot be combined with ownership=baseline",
			);
		}

		const appId = await resolveAppId(context, input);
		const result = await auditLowQualitySkills(context.db, orgId, {
			appId: appId ?? undefined,
			tediId: input.tediId,
			ownership,
			slug: input.slug,
			lifecycleStates: input.lifecycleStates,
			maxSuccessCount: input.maxSuccessCount,
			minSlugLength: input.minSlugLength,
			orphanOlderThanDays: input.orphanOlderThanDays,
			limit: input.limit,
			offset: input.offset,
		});

		// Run history does not show a skill that is only read, so each candidate
		// is checked against its declared users before it is called unused.
		const inUse = new Map<string, string[]>();
		for (let offset = 0; offset < result.candidates.length; offset += 10)
			await Promise.all(
				result.candidates.slice(offset, offset + 10).map(async ({ entry }) => {
					const blocking = skillUsersBlockingArchive(
						await listSkillUsers(context.db, { orgId, skillId: entry.id }),
					);
					if (blocking.length > 0)
						inUse.set(
							entry.id,
							blocking.map((user) => user.label),
						);
				}),
			);

		let archivedCount = 0;
		if (input.archive) {
			const { actorId, actorType, actorMetadata } = auditActor(context);
			for (const candidate of result.candidates) {
				const entry = candidate.entry;
				if (inUse.has(entry.id) || entry.lifecycleState === "archived")
					continue;
				const existingReasoning = entry.revisionReasoning?.trim();
				const reasonCodes = candidate.reasons.map((reason) => reason.code);
				const note = `Archived by audit_low_quality_skills: ${reasonCodes.join(", ")}`;
				await updateSkillEntry(context.db, entry.id, {
					lifecycleState: "archived",
					revision: (entry.revision ?? 1) + 1,
					revisionReasoning: existingReasoning
						? `${existingReasoning}\n${note}`
						: note,
				});
				invalidateSkillCaches(context, orgId, "skill.archived");
				await emitAuditEvent(context.db, {
					organizationId: orgId,
					actorId,
					actorType,
					action: "skill.archived",
					resourceType: "skill",
					resourceId: entry.id,
					metadata: { ...actorMetadata, reasonCodes },
				});
				archivedCount += 1;
			}
		}

		return {
			applied: input.archive,
			archivedCount,
			candidates: result.candidates.map((candidate) => {
				const entry = candidate.entry;
				return {
					...(inUse.has(entry.id) ? { inUse: inUse.get(entry.id) } : {}),
					id: entry.id,
					title: entry.title,
					slug: entry.slug,
					description: entry.description,
					tediId: entry.tediId,
					appId: entry.appId,
					lifecycleState: entry.lifecycleState,
					visibility: entry.visibility,
					successCount: entry.successCount,
					failureCount: entry.failureCount,
					lastUsedAt: entry.lastUsedAt,
					createdAt: entry.createdAt,
					updatedAt: entry.updatedAt,
					score: candidate.score,
					reasons: candidate.reasons,
				};
			}),
			limit: result.limit,
			offset: result.offset,
			ownership,
			scanned: result.scanned,
			total: result.total,
			warnings: [
				...(result.scanned >= 1000
					? [
							"Audit scanned the first 1000 matching skills; narrow the app, tedi, slug, or lifecycle filters if results look incomplete.",
						]
					: []),
				unusedReportNote(
					`skills not read or used for ${input.orphanOlderThanDays ?? 30} days; usage history covers 90 days`,
				),
			],
		};
	});

export const skillsInspectDraftReadMark = authedSkills.inspectDraftReadMark
	// Keep TTL diagnostics behind the existing sweep permission.
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const entry = await getSkillEntryForMcp(context.db, orgId, {
			id: input.id,
		});
		if (entry?.lifecycleState !== "draft" || entry.visibility !== "org") {
			throw createError(ErrorCodes.NOT_FOUND, "Organization draft not found");
		}
		const marks = await getReadMarkDates(context.db, orgId, "skill", [
			entry.id,
		]);
		return { lastReadOn: marks.get(entry.id) ?? null };
	});

export const skillsSweepDraftTtl = authedSkills.sweepDraftTtl
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		if (input.review) {
			await requireOwnerAdminWorkItemAuthor(
				context,
				orgId,
				"Archiving unused drafts",
			);
		}
		const dryRun = input.review
			? input.review.action === "preview"
			: input.dryRun;
		const result = await sweepExpiredDraftSkills(context.db, {
			organizationId: orgId,
			olderThanDays: input.olderThanDays,
			limit: input.review ? 50 : input.limit,
			dryRun,
			review: input.review,
		});
		if (!dryRun && result.archived > 0) {
			invalidateSkillCaches(context, orgId, "skill.archived");
			const { actorId, actorType, actorMetadata } = auditActor(context);
			await emitAuditEvent(context.db, {
				organizationId: orgId,
				actorId,
				actorType,
				action: "skill.archived",
				resourceType: "skill",
				metadata: {
					...actorMetadata,
					reasonCodes: ["DRAFT_TTL_EXPIRED"],
					skillIds: result.entries.map((entry) => entry.id),
				},
			});
			console.log(
				`[Skills] draft-TTL sweep archived ${result.archived} zero-use draft(s) for org ${orgId}: ${result.entries
					.map((entry) => entry.slug ?? entry.id)
					.join(", ")}`,
			);
		}
		// The contract output has no free-text field for the sweep's "unused"
		// caveat, so it is logged instead of returned.
		console.log(
			`[Skills] draft-TTL sweep note for org ${orgId}: ${result.note}`,
		);
		return {
			applied: !dryRun,
			archived: result.archived,
			cutoff: result.cutoff,
			entries: result.entries,
		};
	});
