/** Create and edit skill handlers: `skills.record` and `skills.improve`. */

import {
	getNonArchivedSkillEntryBySlug,
	getSkillEntry,
} from "@tedix/db/queries/cognitive/skill-lookups";
import { resolveToolSlugsForApp } from "@tedix/db/queries/cognitive/skill-tool-metadata";
import {
	type SkillValidationIssue,
	slugify,
	validateSkillInput,
} from "@tedix/db/queries/cognitive/skill-validation";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import { disableSkillScheduleInContent } from "@tedix/db/queries/skill-schedules/lifecycle";
import { getSkillSchedule } from "@tedix/db/queries/skill-schedules/reads";
import { getTediOrganizationId } from "@tedix/db/queries/tedi-reads";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import { toJsonRecord } from "@tedix/db/utils/json";
import { assertSkillPromotionPremortem } from "../../services/decision-hygiene";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import { verifiedActiveUserMembership } from "./work-items-user-membership";
import {
	effectiveSkillPaceLayer,
	isSkillContentMutation,
	recordLayerApprovalRequired,
	requireLifecycleOverrideAuthority,
	updateSkillEntryGated,
} from "./skill-governance-checks";
import {
	coerceArrayOptional,
	mergeToolSlugsFromInputAndMetadata,
} from "./cognitive-skill-normalization";
import {
	applyValidationGate,
	createSkillFromInput,
	resolveAppId,
	syncSkillScheduleProjection,
	validatedSkillSchedule,
	assertSkillArchiveAllowed,
} from "./cognitive-skill-shared";
import { callerTurnWorkspace } from "./workspace-request-context";
import {
	ensureWorkspaceSkillDependencyLinks,
	ensureWorkspaceSkillLink,
} from "./os-workspaces-shared";
import { requireWorkspace } from "./workspace-guards";
import {
	assertScheduleEditAuthority,
	authedSkills,
	isLifecycleOverrideAuthority,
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
