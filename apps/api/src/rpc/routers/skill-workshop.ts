/** Skill Workshop proposal inspection, revision, and disposition. */

import { removeSkillImprovementCopy } from "@tedix/db/queries/cognitive/skill-improvement-cleanup";
import { updateSkillEntry } from "@tedix/db/queries/cognitive/skill-crud";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { invalidateSkillCaches } from "../../services/skill-cache-invalidation";
import {
	computeSkillPromotion,
	computeSkillPromotionBlockers,
	defaultPromotedLifecycleState,
} from "@tedix/db/queries/cognitive/skill-promotion";
import { resolveToolSlugsForApp } from "@tedix/db/queries/cognitive/skill-tool-metadata";
import { validateSkillInput } from "@tedix/db/queries/cognitive/skill-validation";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import { clampLifecycleToTediForceCeiling } from "@tedix/db/queries/skill-lifecycle";
import { toJsonRecord } from "@tedix/db/utils/json";
import { assertSkillPromotionPremortem } from "../../services/decision-hygiene";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import {
	coerceArrayOptional,
	extractMcpToolMetadata,
	mergeToolSlugsFromInputAndMetadata,
} from "./cognitive-skill-normalization";
import {
	applyValidationGate,
	resolveAppId,
	syncSkillScheduleProjection,
	validatedSkillSchedule,
} from "./cognitive-skill-shared";
import {
	appendRevisionReasoning,
	authedSkills,
	sha256Digest,
	skillProposalApplyAuthority,
} from "./cognitive-shared";
import {
	getSkillWorkshopProposal,
	WORKFLOW_IMPROVEMENT_TAG,
	BASELINE_RUN_TAG_PREFIX,
	BASELINE_WORKFLOW_TAG_PREFIX,
	CANDIDATE_WORKFLOW_TAG_PREFIX,
	updateSkillEntryGated,
} from "./skill-governance-checks";

export const skillsInspectWorkshop = authedSkills.inspectWorkshop
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const existing = await getSkillWorkshopProposal(context, orgId, input);
		const validation = await validateSkillInput(
			context.db,
			{
				title: existing.title,
				description: existing.description ?? undefined,
				summary: existing.summary ?? undefined,
				content: existing.content,
				files: existing.files ?? null,
				toolSlugs: extractMcpToolMetadata(existing.content),
				metadataToolSlugs: extractMcpToolMetadata(existing.content),
			},
			existing.appId ?? null,
		);
		const blockers = await computeSkillPromotionBlockers(context.db, existing);
		const { changes } = computeSkillPromotion(existing);
		return {
			entry: existing,
			validation,
			promotion: {
				id: existing.id,
				applied: false,
				changes: [...blockers, ...changes],
				entry: null,
			},
		};
	});

export const skillsReviseWorkshop = authedSkills.reviseWorkshop
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		await getSkillWorkshopProposal(context, orgId, { id: input.id });
		const existing = await getSkillEntry(context.db, input.id, orgId);
		if (!existing) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");

		let domainId: string | undefined;
		if (input.domain !== undefined) {
			const domain = await getOrCreateDomain(
				context.db,
				{ organizationId: orgId },
				input.domain,
			);
			domainId = domain.id;
		}
		const resolvedAppId = await resolveAppId(context, input);
		const scopeAppId = resolvedAppId ?? existing.appId ?? null;
		const effectiveContent = input.content ?? existing.content;
		const { allToolSlugs, metadataToolSlugs } =
			mergeToolSlugsFromInputAndMetadata({
				toolSlugs: input.toolSlugs,
				content: effectiveContent,
			});
		if (input.toolSlugs?.length && !scopeAppId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"toolSlugs requires appId or appSlug for resolution scope",
			);
		}
		const validateMode = input.validate ?? "error";
		if (validateMode !== "skip") {
			const result = await validateSkillInput(
				context.db,
				{
					title: input.title ?? existing.title,
					description: input.description ?? existing.description ?? undefined,
					summary: input.summary ?? existing.summary ?? undefined,
					content: effectiveContent,
					files: input.files ?? existing.files ?? null,
					toolSlugs: allToolSlugs,
					metadataToolSlugs,
				},
				scopeAppId,
			);
			applyValidationGate(result, validateMode);
		}

		let toolIdsUpdate: string[] | undefined;
		if (input.toolIds !== undefined || allToolSlugs.length) {
			const explicit =
				input.toolIds !== undefined
					? (coerceArrayOptional(input.toolIds) ?? [])
					: ((existing.toolIds as string[] | null | undefined) ?? []);
			const slugIds: string[] = [];
			if (allToolSlugs.length && scopeAppId) {
				const { resolvedIds, unresolved } = await resolveToolSlugsForApp(
					context.db,
					scopeAppId,
					allToolSlugs,
				);
				if (unresolved.length > 0 && validateMode === "error") {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`toolSlugs not found in app_tools for app ${scopeAppId}: ${unresolved.join(", ")}`,
					);
				}
				slugIds.push(...resolvedIds);
			}
			toolIdsUpdate = [...new Set([...explicit, ...slugIds])];
		}

		let tags =
			input.tags !== undefined ? coerceArrayOptional(input.tags) : undefined;
		if (existing.tags?.includes(WORKFLOW_IMPROVEMENT_TAG)) {
			const candidateSource = (
				input.files !== undefined ? input.files : existing.files
			)?.["scripts/workflow.ts"];
			tags = [
				...(tags ?? existing.tags).filter(
					(tag) =>
						tag !== WORKFLOW_IMPROVEMENT_TAG &&
						!tag.startsWith(BASELINE_RUN_TAG_PREFIX) &&
						!tag.startsWith(BASELINE_WORKFLOW_TAG_PREFIX) &&
						!tag.startsWith(CANDIDATE_WORKFLOW_TAG_PREFIX),
				),
				...existing.tags.filter(
					(tag) =>
						tag === WORKFLOW_IMPROVEMENT_TAG ||
						tag.startsWith(BASELINE_RUN_TAG_PREFIX) ||
						tag.startsWith(BASELINE_WORKFLOW_TAG_PREFIX),
				),
				...(candidateSource
					? [
							`${CANDIDATE_WORKFLOW_TAG_PREFIX}${await sha256Digest(candidateSource)}`,
						]
					: []),
			];
		}

		await updateSkillEntry(context.db, input.id, {
			...(input.title !== undefined ? { title: input.title } : {}),
			...(input.content !== undefined ? { content: input.content } : {}),
			...(input.files !== undefined ? { files: input.files } : {}),
			...(input.description !== undefined
				? { description: input.description }
				: {}),
			...(input.visibility !== undefined
				? { visibility: input.visibility }
				: {}),
			...(domainId !== undefined ? { domainId } : {}),
			revisionReasoning: appendRevisionReasoning(
				existing,
				input.revisionReasoning ?? "Revised Skill Workshop proposal.",
			),
			...(input.inputSchema !== undefined
				? { inputSchema: toJsonRecord(input.inputSchema) }
				: {}),
			...(input.agentSkillsFormat !== undefined
				? { agentSkillsFormat: input.agentSkillsFormat }
				: {}),
			...(resolvedAppId !== null ? { appId: resolvedAppId } : {}),
			...(toolIdsUpdate !== undefined ? { toolIds: toolIdsUpdate } : {}),
			...(input.summary !== undefined ? { summary: input.summary } : {}),
			...(tags !== undefined ? { tags } : {}),
			...(input.audience !== undefined
				? { audience: coerceArrayOptional(input.audience) }
				: {}),
			...(input.preconditions !== undefined
				? { preconditions: input.preconditions }
				: {}),
			lifecycleState: "draft",
			revision: existing.revision + 1,
		});

		invalidateSkillCaches(context, orgId, "skill.updated");
		const updated = await getSkillEntry(context.db, input.id, orgId);
		if (updated) {
			await syncSkillScheduleProjection(
				context,
				updated,
				validatedSkillSchedule(updated.content, updated.tediId),
			);
		}
		return { entry: updated! };
	});

export const skillsApplyWorkshop = authedSkills.applyWorkshop
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const existing = await getSkillWorkshopProposal(context, orgId, input);
		// Disposer separation: human/apikey pass; a tedi may apply only a
		// DIFFERENT identity's proposal; anonymous machine credentials fail.
		const applyAuthority = skillProposalApplyAuthority(context, existing);
		// Automation runs unattended once active, so a person decides that.
		// A tedi may still apply a proposal that changes only instructions.
		if (
			applyAuthority.kind === "tedi" &&
			existing.files?.["scripts/workflow.ts"] !== undefined
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This proposal includes automation (scripts/workflow.ts). A signed-in owner or admin must test and apply it; a tedi cannot activate code another agent wrote.",
			);
		}
		if (existing.tags?.includes(WORKFLOW_IMPROVEMENT_TAG)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Workflow improvement proposals must use activateWorkflowImprovement so certification and baseline revision checks cannot be bypassed",
			);
		}
		// Force ceiling: a tedi apply authority may force-promote to at
		// most `active`. A request above the ceiling is CLAMPED (never a
		// silent success at a lower state — the clamp is annotated in the
		// changes list and the durable revisionReasoning).
		const requestedLifecycle =
			input.lifecycleState ??
			defaultPromotedLifecycleState(existing.lifecycleState ?? "active");
		const targetLifecycle =
			applyAuthority.kind === "tedi"
				? clampLifecycleToTediForceCeiling(
						existing.lifecycleState,
						requestedLifecycle,
					)
				: requestedLifecycle;
		const clampChange =
			targetLifecycle !== requestedLifecycle
				? {
						code: "TEDI_APPLY_LIFECYCLE_CLAMPED",
						field: "lifecycleState",
						before: requestedLifecycle,
						after: targetLifecycle,
						note: `Requested "${requestedLifecycle}" clamped to "${targetLifecycle}": a tedi apply authority can force-promote to at most "active" (force ceiling); proven requires ledger-verified execution evidence and crystallized requires muscle crystallization or an operator.`,
					}
				: null;
		// P5 decision hygiene: record-layer promotions/mutations require a
		// Klein-2007 premortem; operators may skip with a logged reason. Gated
		// on the EFFECTIVE (post-clamp) target — the transition that happens.
		const premortemGate = assertSkillPromotionPremortem({
			existing,
			targetLifecycleState: targetLifecycle,
			premortem: input.premortem,
			skipReason: input.skipPremortemReason,
			operatorAuthority: applyAuthority.kind === "operator",
		});
		validatedSkillSchedule(existing.content, null);
		const applyReasoning = [
			input.revisionReasoning ?? "Applied Skill Workshop proposal.",
			...(clampChange ? [clampChange.note] : []),
			...(premortemGate.auditLine ? [premortemGate.auditLine] : []),
		].join("\n");
		const { changes, patch } = computeSkillPromotion(existing, {
			visibility: input.visibility,
			lifecycleState: targetLifecycle,
			supersedesId: input.supersedesId,
			revisionReasoning: applyReasoning,
		});
		const blockers = await computeSkillPromotionBlockers(context.db, existing);
		const allChanges = [
			...blockers,
			...(clampChange ? [clampChange] : []),
			...changes,
		];
		if (blockers.length > 0) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Skill Workshop apply blocked: ${blockers.map((change) => change.code).join(", ")}`,
				{ blockers },
			);
		}
		if (Object.keys(patch).length === 0) {
			return {
				id: existing.id,
				applied: false,
				changes: allChanges,
				entry: existing,
			};
		}
		// skillProposalApplyAuthority above proved a non-proposer disposer —
		// apply is the sanctioned override of execute-to-promote gating. The
		// same authority is re-asserted at the db layer (two-layer gate).
		await updateSkillEntryGated(context, existing.id, patch, {
			promotion: true,
			force: true,
			forceAuthority: applyAuthority,
		});
		const updated = await getSkillEntry(context.db, existing.id, orgId);
		if (updated) {
			await syncSkillScheduleProjection(context, updated, null);
		}
		return {
			id: existing.id,
			applied: true,
			changes: allChanges,
			entry: updated ?? null,
		};
	});

export const skillsRejectWorkshop = authedSkills.rejectWorkshop
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const existing = await getSkillWorkshopProposal(context, orgId, {
			id: input.id,
		});
		if (
			existing.tags?.includes(WORKFLOW_IMPROVEMENT_TAG) &&
			existing.sourceSkillId
		) {
			const removed = await removeSkillImprovementCopy(context.db, {
				organizationId: orgId,
				id: existing.id,
				reason: `Rejected: ${input.reason}`,
			});
			if (!removed)
				throw createError(
					ErrorCodes.CONFLICT,
					"This improvement was kept because it was adopted, has a run in progress, or its main skill is unavailable.",
				);
			invalidateSkillCaches(context, orgId, "skill.deleted");
			return { entry: null, removedId: existing.id };
		}
		await updateSkillEntry(context.db, existing.id, {
			lifecycleState: "archived",
			revision: existing.revision + 1,
			revisionReasoning: appendRevisionReasoning(
				existing,
				`Rejected Skill Workshop proposal: ${input.reason}`,
			),
		});
		invalidateSkillCaches(context, orgId, "skill.updated");
		const updated = await getSkillEntry(context.db, existing.id, orgId);
		if (updated) {
			await syncSkillScheduleProjection(context, updated, null);
		}
		return { entry: updated! };
	});

export const skillsQuarantineWorkshop = authedSkills.quarantineWorkshop
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const existing = await getSkillWorkshopProposal(context, orgId, {
			id: input.id,
		});
		await updateSkillEntry(context.db, existing.id, {
			lifecycleState: "stale",
			revision: existing.revision + 1,
			revisionReasoning: appendRevisionReasoning(
				existing,
				`Quarantined Skill Workshop proposal: ${input.reason}`,
			),
		});
		invalidateSkillCaches(context, orgId, "skill.updated");
		const updated = await getSkillEntry(context.db, existing.id, orgId);
		if (updated) {
			await syncSkillScheduleProjection(context, updated, null);
		}
		return { entry: updated! };
	});
