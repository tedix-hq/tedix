/** CRUD, catalog, validation-preview, repair, and promotion handlers. */

import { getAppById } from "@tedix/db/queries/app-records";
import {
	listSkillSummariesByApp,
	listSkillSummariesByApps,
	listSkillsByApp,
} from "@tedix/db/queries/cognitive/skill-catalog";
import {
	deleteSkillEntry,
	getNonArchivedSkillEntryBySlug,
	getSkillEntry,
	getSkillEntryBySlug,
	getSkillEntryForMcp,
	updateSkillEntry,
} from "@tedix/db/queries/cognitive/skill-crud";
import { invalidateSkillCaches } from "../../services/skill-cache-invalidation";
import {
	listAllSkillsForOrg,
	listSkillPromotionCandidates,
} from "@tedix/db/queries/cognitive/skill-inventory";
import { moveSkillToFolder } from "@tedix/db/queries/cognitive/skill-folders";
import {
	computeSkillPromotion,
	computeSkillPromotionBlockers,
} from "@tedix/db/queries/cognitive/skill-promotion";
import { auditLowQualitySkills } from "@tedix/db/queries/cognitive/skill-quality";
import {
	listSkillUsers,
	skillUsersBlockingArchive,
} from "@tedix/db/queries/cognitive/skill-users";
import { computeSkillRepairs } from "@tedix/db/queries/cognitive/skill-repair";
import { findSkillForTask } from "@tedix/db/queries/cognitive/skill-search";
import { resolveToolSlugsForApp } from "@tedix/db/queries/cognitive/skill-tool-metadata";
import { readSkillToolRefs } from "@tedix/api-contract/utils/skill-manifest";
import {
	type SkillValidationIssue,
	slugify,
	validateSkillInput,
} from "@tedix/db/queries/cognitive/skill-validation";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import { sweepExpiredDraftSkills } from "@tedix/db/queries/skill-lifecycle";
import { listSkillRetrievalUtility } from "@tedix/db/queries/skill-retrieval-utility";
import {
	disableSkillScheduleInContent,
	getSkillSchedule,
} from "@tedix/db/queries/skill-schedules";
import { recordSkillUsageEvent } from "@tedix/db/queries/skill-usage";
import { getTediOrganizationId } from "@tedix/db/queries/tedis";
import {
	getReadMarkDates,
	markRowsRead,
	unusedReportNote,
} from "@tedix/db/queries/read-marks";
import type { SkillEntry } from "@tedix/db/schema/cognitive";
import { toJsonRecord } from "@tedix/db/utils/json";
import { assertSkillPromotionPremortem } from "../../services/decision-hygiene";
import {
	AUTHZ,
	createScopeMiddleware,
	withPermission,
} from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import { verifiedActiveUserMembership } from "./work-items-principal";
import { requireOwnerAdminWorkItemAuthor } from "./work-items/policy-helpers";
import {
	effectiveSkillPaceLayer,
	isSkillContentMutation,
	recordLayerApprovalRequired,
	requireHumanSkillActivation,
	requireLifecycleOverrideAuthority,
	updateSkillEntryGated,
	WORKFLOW_IMPROVEMENT_TAG,
} from "./cognitive-skill-governance";
import {
	applyValidationGate,
	coerceArray,
	coerceArrayOptional,
	compactPromotionCandidate,
	createSkillFromInput,
	expectedSkillScheduleProjection,
	MCP_TOOLS_METADATA_KEY,
	mergeToolSlugsFromInputAndMetadata,
	resolveAppId,
	skillScheduleProjectionMatches,
	storedSkillScheduleProjection,
	stripSkillFrontmatter,
	syncSkillScheduleProjection,
	scheduledSkillPromotionBlocker,
	validatedSkillSchedule,
	assertSkillArchiveAllowed,
} from "./cognitive-skill-shared";
import {
	callerTurnWorkspace,
	ensureWorkspaceSkillDependencyLinks,
	ensureWorkspaceSkillLink,
	requireWorkspace,
} from "./os-workspaces-shared";
import {
	assertScheduleEditAuthority,
	authedSkills,
	isLifecycleOverrideAuthority,
	sha256Digest,
	skillSchedulePolicyChanged,
} from "./cognitive-shared";

export const skillsRecord = authedSkills.record
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const { workspaceId, ...skillInput } = input;
		// Check the Workspace before the skill exists, so a bad id creates nothing.
		// Without one, a skill made in a Workspace chat belongs to that Workspace.
		const workspace = workspaceId
			? await requireWorkspace(context, workspaceId)
			: await callerTurnWorkspace(context);
		const { entry, warnings } = await createSkillFromInput(
			context,
			orgId,
			skillInput,
		);
		if (workspace) await linkSkillToWorkspace(context, workspace, entry);
		await markRowsRead(context.db, orgId, "skill", [entry.id]);
		return { entry, ...(warnings.length ? { warnings } : {}) };
	});

/** Link a skill, its tedi and the connections it uses to a Workspace. */
async function linkSkillToWorkspace(
	context: BaseContext,
	workspace: { organizationId: string; id: string },
	skill: {
		id: string;
		title: string;
		tediId: string | null;
		content: string | null;
		files: unknown;
	},
) {
	const scope = {
		organizationId: workspace.organizationId,
		workspaceId: workspace.id,
	};
	await ensureWorkspaceSkillLink(context, {
		...scope,
		skillId: skill.id,
		name: skill.title,
	});
	await ensureWorkspaceSkillDependencyLinks(context, { ...scope, skill });
}

export const skillsImprove = authedSkills.improve
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const existing = await getSkillEntry(context.db, input.id, orgId);
		if (!existing) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		// A display-title edit does not change the canonical slug or manifest.
		// Do not revalidate stored tools or reconcile timers as a side effect.
		const titleOnly =
			input.title !== undefined &&
			Object.entries(input).every(
				([key, value]) =>
					value === undefined ||
					["id", "title", "revisionReasoning", "validate"].includes(key),
			);
		if (titleOnly) {
			await updateSkillEntryGated(
				context,
				existing.id,
				{
					title: input.title,
					revision: existing.revision + 1,
					...(input.revisionReasoning !== undefined
						? { revisionReasoning: input.revisionReasoning }
						: {}),
				},
				{ organizationId: orgId },
			);
			const updated = await getSkillEntry(context.db, existing.id, orgId);
			if (!updated) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
			await markRowsRead(context.db, orgId, "skill", [updated.id]);
			return { entry: updated };
		}
		if (
			input.lifecycleState === "archived" &&
			existing.lifecycleState !== "archived"
		)
			await assertSkillArchiveAllowed(
				context,
				existing,
				input.acknowledgeUsedBy,
			);

		if (
			existing.lifecycleState === "draft" &&
			(input.lifecycleState === "active" ||
				input.lifecycleState === "proven" ||
				input.lifecycleState === "crystallized")
		) {
			if (context.tediId || context.externalAgentPrincipalId) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Turning a draft skill back on requires a direct human decision",
				);
			}
			const membership = await verifiedActiveUserMembership(
				context,
				orgId,
				"owner or admin",
			);
			if (membership.role !== "owner" && membership.role !== "admin") {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only a signed-in owner or admin can turn a draft skill back on",
				);
			}
		}

		// Layer-scaled governance: record-layer (crystallized) skills are
		// systems of record. Content/workflow mutations by agent-authenticated
		// callers require human/operator approval (policy-pack
		// paceLayerPolicy.record.approvalRequired, default true) — the same
		// allowlist as the capability-mutation gate. Human users and operator
		// API keys pass.
		if (
			isSkillContentMutation(input) &&
			effectiveSkillPaceLayer(existing) === "record" &&
			!isLifecycleOverrideAuthority(context) &&
			(await recordLayerApprovalRequired(context, existing))
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"record-layer skill mutation requires approval: content/workflow updates to a crystallized (record-layer) skill need a signed-in human or an operator API key; agent-authenticated callers cannot mutate systems of record directly",
				{
					code: "RECORD_LAYER_MUTATION_REQUIRES_APPROVAL",
					skillId: existing.id,
					paceLayer: "record",
				},
			);
		}

		// P5 decision hygiene parity: improve can move lifecycle and mutate
		// record-layer content directly, so it runs the same Klein-2007
		// premortem gate as promote/apply — armed when a lifecycle target is
		// requested or the skill's substance is mutated, required when the
		// promotion touches the record layer. Operators may skip with a logged
		// skipPremortemReason; agent callers can never skip.
		const premortemGate =
			input.lifecycleState !== undefined || isSkillContentMutation(input)
				? assertSkillPromotionPremortem({
						existing,
						// Unlike promote, improve without a lifecycle input leaves the
						// state unchanged — gate on the CURRENT state, not the
						// default-promotion target.
						targetLifecycleState:
							input.lifecycleState ?? existing.lifecycleState ?? "draft",
						premortem: input.premortem,
						skipReason: input.skipPremortemReason,
						operatorAuthority: isLifecycleOverrideAuthority(context),
					})
				: null;
		const revisionReasoningWithPremortem = premortemGate?.auditLine
			? input.revisionReasoning
				? `${input.revisionReasoning}\n${premortemGate.auditLine}`
				: premortemGate.auditLine
			: input.revisionReasoning;

		// Owner-only schedule edits: a free-text agent turn batch-disabled eight
		// schedules on skills it did not own. Structural comparison —
		// prose/formatting edits never trip the gate; only a changed schedule
		// policy does. The attach-only tediId in THIS call counts as the owner for
		// an ownerless skill (same chicken-and-egg rule the schedule validator uses).
		if (
			input.content !== undefined &&
			skillSchedulePolicyChanged(existing.content ?? "", input.content)
		) {
			assertScheduleEditAuthority(context, {
				id: existing.id,
				owningTediId:
					existing.tediId ?? (input.tediId !== undefined ? input.tediId : null),
			});
		}

		if (input.slug !== undefined && input.slug !== existing.slug) {
			const canonicalSlug = slugify(input.slug);
			if (canonicalSlug !== input.slug) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Skill slug must already be canonical lowercase kebab-case",
				);
			}
			const collision = await getNonArchivedSkillEntryBySlug(
				context.db,
				orgId,
				canonicalSlug,
			);
			if (collision && collision.id !== existing.id) {
				throw createError(
					ErrorCodes.CONFLICT,
					`Skill slug ${canonicalSlug} is already owned by a non-archived skill`,
				);
			}
		}

		// Resolve domain if changed
		let domainId: string | undefined;
		if (input.domain !== undefined) {
			const domain = await getOrCreateDomain(
				context.db,
				{ organizationId: orgId },
				input.domain,
			);
			domainId = domain.id;
		}

		// Resolve appId (from appId or appSlug). Falls back to existing.appId for toolSlug scope.
		const resolvedAppId = await resolveAppId(context, input);
		const scopeAppId = resolvedAppId ?? existing.appId ?? null;
		const restoring =
			existing.lifecycleState === "archived" &&
			input.lifecycleState !== undefined &&
			input.lifecycleState !== "archived";
		// Older archives can still declare an enabled schedule after their timer is repaired.
		const effectiveContent =
			restoring &&
			(input.content === undefined || input.content === existing.content)
				? disableSkillScheduleInContent(existing.content)
				: (input.content ?? existing.content);
		// The would-be owner: an attach-only tediId in THIS call must count, or
		// attaching an owner and declaring a schedule in one improve is a
		// chicken-and-egg rejection (observed live: the combined call 400'd on
		// "must have an owning tediId" while the row it was about to fix sat
		// tedi-less).
		const schedule = validatedSkillSchedule(
			effectiveContent,
			input.tediId ?? existing.tediId,
		);
		const priorSchedule = await getSkillSchedule(context.db, existing.id);
		const scheduledBefore = Boolean(
			priorSchedule?.organizationId === orgId && priorSchedule.enabled,
		);
		const { allToolSlugs, metadataToolSlugs } =
			mergeToolSlugsFromInputAndMetadata({
				toolSlugs: input.toolSlugs,
				content: effectiveContent,
			});

		// Guard: explicit toolSlugs requires an app scope. Frontmatter metadata
		// may still be validated as a warning when the scope is missing.
		if (input.toolSlugs?.length && !scopeAppId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"toolSlugs requires appId or appSlug for resolution scope",
			);
		}

		// Validation gate. Improve allows partial input — fall back to existing values.
		const validateMode = input.validate ?? "error";
		let gateWarnings: SkillValidationIssue[] = [];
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
					mcpAppBindings: existing.mcpAppBindings,
					organizationId: existing.organizationId,
				},
				scopeAppId,
			);
			gateWarnings = applyValidationGate(result, validateMode);
		}

		// Resolve toolSlugs → UUIDs and merge with toolIds (or existing toolIds).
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
			const merged = new Set([...explicit, ...slugIds]);
			toolIdsUpdate = [...merged];
		}

		// Attach-only ownership. A tedi-less skill (every skill authored before
		// the skill-native-scheduling ADR) cannot register a schedule — the
		// scheduler executes under the owning tedi identity. Attaching an owner is
		// not an authority escalation: this write already requires org authority
		// over the skill. TRANSFERRING ownership is, and is rejected here.
		if (input.tediId !== undefined) {
			if (existing.tediId && existing.tediId !== input.tediId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Skill ownership transfer is not supported via improve — the skill already has an owning tedi",
				);
			}
			const tediOrg = await getTediOrganizationId(context.db, input.tediId);
			if (tediOrg !== orgId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"tediId does not belong to this organization",
				);
			}
		}

		const forceLifecycle = input.force === true;
		if (forceLifecycle) requireLifecycleOverrideAuthority(context);
		// Manual pace-layer override rides the same force-authority path as
		// lifecycle overrides (auto-derived from lifecycle otherwise).
		if (input.paceLayer !== undefined && !forceLifecycle) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"paceLayer is auto-derived from lifecycle; a manual override requires force: true (human/operator authority)",
				{ code: "SKILL_PACE_LAYER_OVERRIDE_BLOCKED" },
			);
		}
		await updateSkillEntryGated(
			context,
			input.id,
			{
				...(input.slug !== undefined ? { slug: input.slug } : {}),
				...(input.title !== undefined ? { title: input.title } : {}),
				...(input.content !== undefined || restoring
					? { content: effectiveContent }
					: {}),
				...(input.files !== undefined ? { files: input.files } : {}),
				...(input.description !== undefined
					? { description: input.description }
					: {}),
				...(input.visibility !== undefined
					? { visibility: input.visibility }
					: {}),
				...(domainId !== undefined ? { domainId } : {}),
				...(revisionReasoningWithPremortem !== undefined
					? { revisionReasoning: revisionReasoningWithPremortem }
					: {}),
				...(input.inputSchema !== undefined
					? { inputSchema: toJsonRecord(input.inputSchema) }
					: {}),
				...(input.agentSkillsFormat !== undefined
					? { agentSkillsFormat: input.agentSkillsFormat }
					: {}),
				...(resolvedAppId !== null ? { appId: resolvedAppId } : {}),
				...(toolIdsUpdate !== undefined ? { toolIds: toolIdsUpdate } : {}),
				...(input.summary !== undefined ? { summary: input.summary } : {}),
				...(input.tags !== undefined
					? { tags: coerceArrayOptional(input.tags) }
					: {}),
				...(input.audience !== undefined
					? { audience: coerceArrayOptional(input.audience) }
					: {}),
				...(input.preconditions !== undefined
					? { preconditions: input.preconditions }
					: {}),
				...(input.lifecycleState !== undefined
					? { lifecycleState: input.lifecycleState }
					: {}),
				...(input.paceLayer !== undefined
					? { paceLayer: input.paceLayer }
					: {}),
				...(input.tediId !== undefined && !existing.tediId
					? { tediId: input.tediId }
					: {}),
				revision: existing.revision + 1,
			},
			// requireLifecycleOverrideAuthority above proved human/apikey.
			forceLifecycle
				? { force: true, forceAuthority: { kind: "operator" } }
				: undefined,
		);

		const updated = await getSkillEntry(context.db, input.id, orgId);

		if (updated) {
			await syncSkillScheduleProjection(context, updated, schedule);
			// A schedule set from a Workspace chat makes the skill run that Workspace.
			if (schedule && !scheduledBefore) {
				const workspace = await callerTurnWorkspace(context);
				if (workspace) await linkSkillToWorkspace(context, workspace, updated);
			}
		}

		if (updated) await markRowsRead(context.db, orgId, "skill", [updated.id]);
		return {
			entry: updated!,
			...(gateWarnings.length ? { warnings: gateWarnings } : {}),
		};
	});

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
		await markRowsRead(context.db, orgId, "skill", [entry.id]);
		return {
			entry,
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
>(entry: T): T & { tools?: string[] } {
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
		await markRowsRead(
			context.db,
			orgId,
			"skill",
			page.entries
				.filter((entry) => entry.lifecycleState !== "draft")
				.map((entry) => entry.id),
		);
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
			for (const candidate of result.candidates) {
				const entry = candidate.entry;
				if (inUse.has(entry.id)) continue;
				const existingReasoning = entry.revisionReasoning?.trim();
				const note = `Archived by audit_low_quality_skills: ${candidate.reasons.map((reason) => reason.code).join(", ")}`;
				await updateSkillEntry(context.db, entry.id, {
					lifecycleState: "archived",
					revision: (entry.revision ?? 1) + 1,
					revisionReasoning: existingReasoning
						? `${existingReasoning}\n${note}`
						: note,
				});
				invalidateSkillCaches(context, orgId, "skill.archived");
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
					`orphan window ${input.orphanOlderThanDays ?? 30} day(s); skill_usage_events kept 90 day(s)`,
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
		if (!entry) return { entry: null };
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

export const skillsPreview = authedSkills.preview
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		// Resolve appId (from appId or appSlug)
		const resolvedAppId = await resolveAppId(context, input);

		// If updating an existing skill, hydrate fallback values from the stored row.
		const existing = input.id
			? await getSkillEntry(context.db, input.id, orgId)
			: input.slug
				? await getSkillEntryBySlug(context.db, orgId, input.slug)
				: null;
		if ((input.id || input.slug) && !existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		}

		const scopeAppId = resolvedAppId ?? existing?.appId ?? null;

		const effectiveContent = input.content ?? existing?.content ?? "";
		const { allToolSlugs, metadataToolSlugs } =
			mergeToolSlugsFromInputAndMetadata({
				toolSlugs: input.toolSlugs,
				content: effectiveContent,
			});

		// Guard: explicit toolSlugs requires an app scope. Frontmatter metadata
		// remains previewable without a scope and is surfaced as a warning.
		if (input.toolSlugs?.length && !scopeAppId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"toolSlugs requires appId or appSlug for resolution scope",
			);
		}

		// Effective draft (input overrides existing for previewed updates).
		const effective = {
			title: input.title ?? existing?.title ?? "",
			description: input.description ?? existing?.description ?? undefined,
			summary: input.summary ?? existing?.summary ?? undefined,
			content: effectiveContent,
			files:
				input.files ??
				(existing?.files as Record<string, string> | undefined) ??
				null,
		};

		// Always validate (preview returns issues; never throws).
		const validation = await validateSkillInput(
			context.db,
			{
				title: effective.title,
				description: effective.description,
				summary: effective.summary,
				content: effective.content,
				files: effective.files,
				toolSlugs: allToolSlugs,
				metadataToolSlugs,
				mcpAppBindings: existing?.mcpAppBindings,
				organizationId: existing?.organizationId,
			},
			scopeAppId,
		);

		// Compute slug — prefer existing slug on update, else slugify title.
		const slug = existing?.slug ?? slugify(effective.title) ?? "";

		// Resolve toolSlugs → UUIDs and merge with explicit toolIds (and existing).
		const explicitToolIds = coerceArray(input.toolIds) ?? [];
		const baseToolIds: string[] =
			input.toolIds !== undefined
				? explicitToolIds
				: ((existing?.toolIds as string[] | null | undefined) ?? []);
		const slugToolIds: string[] = [];
		if (allToolSlugs.length && scopeAppId) {
			const { resolvedIds } = await resolveToolSlugsForApp(
				context.db,
				scopeAppId,
				allToolSlugs,
			);
			slugToolIds.push(...resolvedIds);
		}
		const resolvedToolIds = [...new Set([...baseToolIds, ...slugToolIds])];

		// Resolve appSlug for skill:// URI (input.appSlug → fetched app slug).
		let appSlug: string | null = input.appSlug ?? null;
		if (!appSlug && scopeAppId) {
			const app = await getAppById(context.db, scopeAppId);
			appSlug = app?.slug ?? null;
		}

		const skillUri = appSlug
			? `skill://${appSlug}/${slug}/SKILL.md`
			: `skill://${slug}/SKILL.md`;

		// Build frontmatter object (matches mcp/tool-registration rendering).
		const description =
			effective.description || effective.summary || effective.title || slug;
		const tags = coerceArray(input.tags) ?? existing?.tags ?? [];
		const audience = input.audience ?? existing?.audience ?? ["assistant"];
		const revision = (existing?.revision ?? 0) + 1;
		const provenance = `${appSlug ?? "tedix"}.mcp.tedix.dev`;

		const frontmatter: Record<string, unknown> = {
			name: slug,
			description,
			...(effective.title ? { title: effective.title } : {}),
			...(effective.summary && effective.summary !== description
				? { summary: effective.summary }
				: {}),
			version: revision,
			...(tags.length ? { tags } : {}),
			...(resolvedToolIds.length ? { tools: resolvedToolIds } : {}),
			...(allToolSlugs.length
				? {
						metadata: {
							[MCP_TOOLS_METADATA_KEY]: allToolSlugs,
						},
					}
				: {}),
			...(audience.length ? { audience } : {}),
			provenance,
		};

		// Render YAML (mirrors tool-registration.ts inline list format).
		const fmLines = [
			"---",
			`name: ${slug}`,
			`description: ${JSON.stringify(description)}`,
		];
		if (effective.title)
			fmLines.push(`title: ${JSON.stringify(effective.title)}`);
		if (effective.summary && effective.summary !== description)
			fmLines.push(`summary: ${JSON.stringify(effective.summary)}`);
		fmLines.push(`version: ${revision}`);
		if (tags.length)
			fmLines.push(
				`tags: [${tags.map((tag) => JSON.stringify(tag)).join(", ")}]`,
			);
		if (resolvedToolIds.length)
			fmLines.push(
				`tools: [${resolvedToolIds
					.map((toolId) => JSON.stringify(toolId))
					.join(", ")}]`,
			);
		if (allToolSlugs.length) {
			fmLines.push("metadata:");
			fmLines.push(
				`  ${JSON.stringify(MCP_TOOLS_METADATA_KEY)}: [${allToolSlugs
					.map((tool) => JSON.stringify(tool))
					.join(", ")}]`,
			);
		}
		if (audience.length)
			fmLines.push(
				`audience: [${audience
					.map((audienceItem) => JSON.stringify(audienceItem))
					.join(", ")}]`,
			);
		fmLines.push(`provenance: ${provenance}`);
		fmLines.push("---");
		const skillBody = stripSkillFrontmatter(effective.content);
		const skillMd = `${fmLines.join("\n")}\n\n${skillBody}`;

		const indexEntry = {
			url: skillUri,
			digest: await sha256Digest(skillMd),
			frontmatter,
		};

		// A preview of an existing skill delivers its stored body.
		if (existing) await markRowsRead(context.db, orgId, "skill", [existing.id]);
		return {
			valid: validation.valid,
			errors: validation.errors,
			warnings: validation.warnings,
			rendered: {
				slug,
				skillUri,
				frontmatter,
				skillMd,
				indexEntry,
				resolvedToolIds,
				...(input.files ? { files: input.files } : {}),
			},
		};
	});

export const skillsRepair = authedSkills.repair
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		if (!input.id && !input.slug) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Either id or slug is required",
			);
		}

		const existing = input.id
			? await getSkillEntry(context.db, input.id, orgId)
			: await getSkillEntryBySlug(context.db, orgId, input.slug!);
		if (!existing) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");

		const { changes, patch } = await computeSkillRepairs(context.db, existing);
		const projectedEntry = { ...existing, ...patch } as SkillEntry;
		const manifestSchedule = validatedSkillSchedule(
			projectedEntry.content,
			projectedEntry.tediId,
		);
		const storedSchedule = await getSkillSchedule(context.db, existing.id);
		const scheduleProjectionChanged = !skillScheduleProjectionMatches(
			projectedEntry,
			manifestSchedule,
			storedSchedule,
		);
		if (scheduleProjectionChanged) {
			changes.push({
				code: "SYNC_SCHEDULE_PROJECTION",
				field: "schedule",
				before: storedSkillScheduleProjection(storedSchedule),
				after: expectedSkillScheduleProjection(
					projectedEntry,
					manifestSchedule,
					Boolean(storedSchedule),
				),
				note: "reconciled from the canonical skill manifest",
			});
		}

		if (input.dryRun) {
			return { id: existing.id, applied: false, changes, entry: null };
		}
		await markRowsRead(context.db, orgId, "skill", [existing.id]);

		const hasPatch = Object.keys(patch).length > 0;
		if (!hasPatch && !scheduleProjectionChanged) {
			return { id: existing.id, applied: false, changes, entry: existing };
		}

		if (hasPatch) {
			await updateSkillEntry(context.db, existing.id, patch);
			invalidateSkillCaches(context, orgId, "skill.updated");
		}
		const updated = hasPatch
			? ((await getSkillEntry(context.db, existing.id, orgId)) ??
				projectedEntry)
			: existing;
		if (scheduleProjectionChanged) {
			await syncSkillScheduleProjection(context, updated, manifestSchedule);
		}
		return {
			id: existing.id,
			applied: true,
			changes,
			entry: updated,
		};
	});

export const skillsPromote = authedSkills.promote
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		if (!input.id && !input.slug) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Either id or slug is required",
			);
		}

		const existing = input.id
			? await getSkillEntry(context.db, input.id, orgId)
			: await getSkillEntryBySlug(context.db, orgId, input.slug!);
		if (!existing) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");

		const forceLifecycle = input.force === true;
		if (forceLifecycle) requireLifecycleOverrideAuthority(context);

		// P5 decision hygiene: record-layer promotions/mutations require a
		// Klein-2007 premortem; operators may skip with a logged reason. Dry
		// runs preview the requirement without blocking.
		const premortemGate = assertSkillPromotionPremortem({
			existing,
			targetLifecycleState: input.lifecycleState,
			premortem: input.premortem,
			skipReason: input.skipPremortemReason,
			operatorAuthority: isLifecycleOverrideAuthority(context),
			dryRun: input.dryRun === true,
		});

		const { changes, patch } = computeSkillPromotion(existing, {
			visibility: input.visibility,
			lifecycleState: input.lifecycleState,
			supersedesId: input.supersedesId,
			revisionReasoning:
				premortemGate.auditLine && input.revisionReasoning
					? `${input.revisionReasoning}\n${premortemGate.auditLine}`
					: (premortemGate.auditLine ?? input.revisionReasoning),
		});
		const blockers = await computeSkillPromotionBlockers(context.db, existing);
		const scheduleBlocker = scheduledSkillPromotionBlocker(existing);
		const allChanges = [
			...(scheduleBlocker ? [scheduleBlocker] : []),
			...blockers,
			...changes,
		];

		if (input.dryRun) {
			return {
				id: existing.id,
				applied: false,
				changes: allChanges,
				entry: null,
			};
		}
		await markRowsRead(context.db, orgId, "skill", [existing.id]);
		if (existing.tags?.includes(WORKFLOW_IMPROVEMENT_TAG)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Workflow improvement proposals must use activateWorkflowImprovement",
			);
		}
		if (scheduleBlocker) {
			throw createError(ErrorCodes.BAD_REQUEST, scheduleBlocker.note);
		}
		if (existing.tediId) requireHumanSkillActivation(context);
		validatedSkillSchedule(existing.content, null);

		if (blockers.length > 0) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Skill promotion blocked: ${blockers.map((change) => change.code).join(", ")}`,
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

		await updateSkillEntryGated(
			context,
			existing.id,
			patch,
			// requireLifecycleOverrideAuthority above proved human/apikey.
			forceLifecycle
				? { force: true, forceAuthority: { kind: "operator" }, promotion: true }
				: { promotion: true },
		);
		const updated = await getSkillEntry(context.db, existing.id, orgId);

		return {
			id: existing.id,
			applied: true,
			changes: allChanges,
			entry: updated ?? null,
		};
	});
