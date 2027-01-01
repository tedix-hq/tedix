import { releaseWorkspaceSkillTediRoles } from "../../services/os-workspace-tedi-role";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { WORKSPACE_SKILL_RESOURCE } from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	type PersonalAccessLevel,
	personalAccessLevel,
	reviewedPersonalAccountName,
} from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { resolveSkillWorkflowExecution } from "../../services/skill-workflow-execution";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import {
	listOsWorkspacePersonalResources,
	listOsWorkspaceSkillLinkCandidates,
	listOsWorkspaceSkillResources,
} from "@tedix/db/queries/os-workspaces/resources";
import { queryWorkspaceResource } from "../../services/workspace-resource-storage";
import { getSkillSchedule } from "@tedix/db/queries/skill-schedules/reads";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { validatePersonalRunSources } from "../../services/personal-resource-delegation-run";
import { scheduledPersonalResourceEnvelope } from "../../services/personal-resource-delegation-source";
import { callSkillRuntime } from "../../services/skill-runtime-client";
import {
	ensureWorkspaceSkillDependencyLinks,
	ensureWorkspaceSkillLink,
} from "./os-workspaces-shared";
import { requireWorkspace } from "./workspace-guards";
import {
	newestLapse,
	ownerSkillGrants,
	personalAccessNeed,
	signedInPerson,
} from "./schedule-access";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const authorOs = authed.use(AUTHZ.osAuthor);

/** A Workspace links at most this many scheduled skills in its Resources. */
export const MAX_SCHEDULES = 20;

const LEVEL_RANK = { none: 0, read: 1, organise: 2 } as const;

/**
 * Run a Workspace's linked skill now: its scheduled run early, or with
 * params a Card review Do it. The run carries only the caller's own active
 * grants for that skill and Workspace, validated like a manual run's; with
 * needs, a missing level stops
 * it before anything runs.
 */
export const runNow = authorOs.schedules.runNow.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const organizationId = workspace.organizationId;
		const caller = signedInPerson(context);
		if (!caller)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a signed-in person can run a Workspace skill now",
			);
		const db = coreQueryDb(context.env);
		const linked = await queryWorkspaceResource(db, "find", {
			organizationId,
			workspaceId: workspace.id,
			...WORKSPACE_SKILL_RESOURCE,
			providerResourceId: input.skillId,
		});
		const skill =
			linked?.status === "active"
				? await getSkillEntry(context.db, input.skillId, organizationId)
				: undefined;
		if (!skill?.tediId)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"This Workspace does not run that skill",
				{ reason: "workspace_skill_unavailable" },
			);
		const { skillDoc, capabilityManifest, workflowSource } =
			resolveSkillWorkflowExecution(skill);
		if (!workflowSource)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"SKILL_NOT_EXECUTABLE: the skill has no scripts/workflow.ts",
				{ reason: "workspace_skill_no_workflow" },
			);
		const grants = await ownerSkillGrants(context, {
			organizationId,
			ownerUserId: caller,
			skill,
			workspaceId: workspace.id,
		});
		if (input.needs) {
			const level = grants.live.reduce<PersonalAccessLevel>((best, row) => {
				const next = personalAccessLevel(row.operations);
				return LEVEL_RANK[next] > LEVEL_RANK[best] ? next : best;
			}, "none");
			if (LEVEL_RANK[level] < LEVEL_RANK[input.needs]) {
				const need = await personalAccessNeed(context, organizationId, skill);
				const account = need
					? (
							await listOsWorkspacePersonalResources(db, {
								organizationId,
								workspaceId: workspace.id,
								personalOwnerUserId: caller,
								providerId: need.providerId,
							})
						).find((row) => row.resourceType === need.resourceType)
					: undefined;
				return {
					status: "needs_access" as const,
					level,
					providerName: need?.providerName ?? null,
					resourceId: account?.id ?? null,
				};
			}
		}
		const lapse = newestLapse(grants);
		if (lapse)
			throw createError(
				ErrorCodes.FORBIDDEN,
				`This skill can no longer use your ${
					reviewedPersonalAccountName(lapse.row.providerId) ?? "account"
				}. ${
					lapse.reason === "disconnected"
						? "Connect the account again in Connections"
						: "Allow it again under Skills and schedules"
				}, then run the skill again`,
			);
		const envelope = scheduledPersonalResourceEnvelope(grants.live);
		const resourceAccessEnvelope = envelope
			? await validatePersonalRunSources(context, {
					tediId: skill.tediId,
					skillId: skill.id,
					resourceAccessEnvelope: envelope,
				})
			: undefined;
		// Without params this is the schedule's run, early: the workflow gets
		// exactly what its scheduled fire would, so a skill that rejects unknown
		// inputs still runs. A card action's params get the Workspace and tedi.
		const params = Object.keys(input.params ?? {}).length
			? { ...input.params, workspaceId: workspace.id, tediId: skill.tediId }
			: ((await getSkillSchedule(context.db, skill.id, organizationId))
					?.params ?? {});
		const dispatched = await callSkillRuntime<{ runId: string }>(
			context,
			"/run",
			{
				createdBy: `user:${caller}`,
				idempotencyKey: input.idempotencyKey,
				skillId: skill.id,
				skillSlug: skill.slug,
				skillRevision: skill.revision,
				orgId: organizationId,
				tediId: skill.tediId,
				params,
				workflowSource,
				skillDoc,
				capabilityManifest,
				...(resourceAccessEnvelope ? { resourceAccessEnvelope } : {}),
			},
		);
		return { status: "started" as const, runId: dispatched.runId };
	},
);

/** Link one skill to the Workspace; repeating it changes nothing. */
export const link = authorOs.schedules.link.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const skill = await getSkillEntry(
			context.db,
			input.skillId,
			workspace.organizationId,
		);
		if (!skill)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"No skill with that id in this organization",
			);
		const scope = {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		};
		const { created, resourceId } = await ensureWorkspaceSkillLink(context, {
			...scope,
			skillId: skill.id,
			name: skill.title,
		});
		await ensureWorkspaceSkillDependencyLinks(context, { ...scope, skill });
		return { resourceId, created };
	},
);

/** Remove the Workspace's link to a skill; the skill itself is untouched. */
export const unlink = authorOs.schedules.unlink.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const db = coreQueryDb(context.env);
		const current = await queryWorkspaceResource(db, "find", {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
			...WORKSPACE_SKILL_RESOURCE,
			providerResourceId: input.skillId,
		});
		if (current?.status !== "active") return { removed: false };
		const row = await queryWorkspaceResource(db, "remove", {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
			resourceId: current.id,
			expectedUpdatedAt: current.updatedAt,
			now: new Date().toISOString(),
		});
		if (!row)
			throw createError(
				ErrorCodes.CONFLICT,
				"The skill link changed; reload and try again",
			);
		await releaseWorkspaceSkillTediRoles(context, {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
			skillId: input.skillId,
		});
		return { removed: true };
	},
);

/**
 * Link every skill the Workspace's own data says runs it: factory lanes bound
 * or linked to it, and skills whose runs wrote its Outputs. A dry run (the
 * default) only reports; a real run is idempotent.
 */
export const linkFactorySkills = authorOs.schedules.linkFactorySkills.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const scope = {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		};
		const db = coreQueryDb(context.env);
		const [candidates, resources] = await Promise.all([
			listOsWorkspaceSkillLinkCandidates(db, scope),
			listOsWorkspaceSkillResources(db, scope),
		]);
		const linked = new Set(resources.map((row) => row.providerResourceId));
		const items = [];
		for (const candidate of candidates.slice(0, MAX_SCHEDULES)) {
			const base = {
				skillId: candidate.skillId,
				name: candidate.title,
				reason: candidate.reason,
			};
			if (linked.has(candidate.skillId)) {
				items.push({ ...base, status: "already_linked" as const });
				continue;
			}
			if (input.dryRun) {
				items.push({ ...base, status: "would_link" as const });
				continue;
			}
			const { created } = await ensureWorkspaceSkillLink(context, {
				...scope,
				skillId: candidate.skillId,
				name: candidate.title,
			});
			linked.add(candidate.skillId);
			items.push({
				...base,
				status: created ? ("linked" as const) : ("already_linked" as const),
			});
		}
		// Every linked skill's tedi and connections become links of their own.
		const dependencies = { tedis: 0, connections: 0 };
		if (!input.dryRun)
			for (const skillId of [...linked].slice(0, MAX_SCHEDULES)) {
				const skill = await getSkillEntry(
					context.db,
					skillId,
					workspace.organizationId,
				);
				if (!skill) continue;
				const added = await ensureWorkspaceSkillDependencyLinks(context, {
					...scope,
					skill,
				});
				dependencies.tedis += added.tedis;
				dependencies.connections += added.connections;
			}
		return {
			dryRun: input.dryRun,
			items,
			linkedTedis: dependencies.tedis,
			linkedConnections: dependencies.connections,
		};
	},
);
