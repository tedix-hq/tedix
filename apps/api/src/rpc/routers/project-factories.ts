/**
 * Factory procedures of the projects router: `create_factory` and
 * `inspect_factory_health`. The build orchestration lives in
 * services/factory-builder.ts; this module binds it to D1 and to the existing
 * skill authoring path, so the lane skill passes the same validation and
 * lifecycle gate as `record_skills`.
 */

import { listSkillUsers } from "@tedix/db/queries/cognitive/skill-users";
import { factoryApprovalContext } from "../../services/factory-approval";
import { ensureWorkspaceTediRole } from "../../services/os-workspace-tedi-role";
import { createRouterClient, implement, ORPCError } from "@orpc/server";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { skillsImprove } from "./cognitive-skill-authoring";
import { setFactoryScheduleEnabled } from "../../services/factory-lifecycle";
import { projectsContract } from "@tedix/api-contract/contracts/projects";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { loadFactoryBuildState } from "@tedix/db/queries/factories/build-state";
import { listFactoryHealth } from "@tedix/db/queries/factories/health";
import {
	getOsOutput,
	listOsOutputs,
} from "../../services/workspace-output-storage-reads";
import {
	getOsWorkspace,
	isOsWorkspaceVisibleTo,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { resolveOsWorkspaceViewer } from "../../services/os-workspace-visibility";
import {
	createProject,
	getProjectByIdForOrganization,
	updateProject,
} from "@tedix/db/queries/projects/crud";
import { ProjectPurposeError } from "@tedix/db/queries/projects/purpose";
import { getSkillSchedule } from "@tedix/db/queries/skill-schedules/reads";
import { createObjective } from "@tedix/db/queries/tedi-objectives";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { FactoryBuildError } from "../../services/factory-build-error";
import { buildFactory } from "../../services/factory-builder";
import type { FactoryStore } from "../../services/factory-store";
import { requireOrgIdOrInput } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	createErrorWithData,
	ErrorCodes,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { isLifecycleOverrideAuthority } from "./cognitive-shared";
import {
	ensureWorkspaceProjectLink,
	ensureWorkspaceSkillLink,
} from "./os-workspaces-shared";
import { updateSkillEntryGated } from "./skill-governance-checks";
import {
	createSkillFromInput,
	syncSkillScheduleProjection,
	validatedSkillSchedule,
} from "./cognitive-skill-shared";

const factoriesOs = implement(projectsContract)
	.$context<BaseContext>()
	.use(withAuth);

function factoryStore(context: BaseContext, orgId: string): FactoryStore {
	const db = context.db;
	const workspaceVisible = async (workspaceId: string) => {
		const row = await getOsWorkspace(db, {
			organizationId: orgId,
			workspaceId,
		});
		return Boolean(
			row &&
			isOsWorkspaceVisibleTo(row, await resolveOsWorkspaceViewer(context)),
		);
	};
	return {
		canActivate: isLifecycleOverrideAuthority(context),
		load: (params) => loadFactoryBuildState(db, { orgId, ...params }),
		callerTediId: context.tediId ?? null,
		async listOwnerCandidates() {
			return (await getTedisByOrganization(db, orgId)).map((tedi) => ({
				id: tedi.id,
				slug: tedi.slug,
				name: tedi.name,
				displayName: tedi.displayName,
				createdAt: tedi.createdAt,
				// The first tedi gets org_admin; an operator promoted to
				// platform_admin is still the operator.
				operator:
					tedi.mcpCapabilityProfile === "org_admin" ||
					tedi.mcpCapabilityProfile === "platform_admin",
			}));
		},
		workspaceExists: workspaceVisible,
		async linkWorkspaceProject(params) {
			const { created } = await ensureWorkspaceProjectLink(context, {
				organizationId: orgId,
				...params,
			});
			return { created };
		},
		async linkWorkspaceSkill(params) {
			const link = await ensureWorkspaceSkillLink(context, {
				organizationId: orgId,
				...params,
			});
			// The lane's tedi runs in this Workspace from now on. The Workspace
			// may come from an existing project's binding, so check it here.
			const skill = await getSkillEntry(db, params.skillId, orgId);
			if (skill?.tediId && (await workspaceVisible(params.workspaceId)))
				await ensureWorkspaceTediRole(context, {
					organizationId: orgId,
					workspaceId: params.workspaceId,
					tediId: skill.tediId,
					note: "Factory lane owner",
				});
			return link;
		},
		async findOutputById(outputId) {
			const row = await getOsOutput(db, { organizationId: orgId, outputId });
			if (!row || row.status !== "active") return null;
			if (row.workspaceId) {
				const workspace = await getOsWorkspace(db, {
					organizationId: orgId,
					workspaceId: row.workspaceId,
				});
				if (
					workspace &&
					!isOsWorkspaceVisibleTo(
						workspace,
						await resolveOsWorkspaceViewer(context),
					)
				)
					return null;
			}
			return { id: row.id, title: row.title, kind: row.kind };
		},
		async findOutputByTitle(params) {
			const wanted = params.title.trim().toLowerCase();
			// Newest first, so a duplicate title resolves to the latest one.
			const row = (
				await listOsOutputs(
					db,
					{ workspaceId: params.workspaceId, organizationId: orgId },
					await resolveOsWorkspaceViewer(context),
					{
						kind: params.kind,
						status: "active",
						limit: 500,
					},
				)
			).find((output) => output.title.trim().toLowerCase() === wanted);
			return row ? { id: row.id, title: row.title, kind: row.kind } : null;
		},
		async createObjective(params) {
			const objective = await createObjective(db, {
				id: crypto.randomUUID(),
				orgId,
				tediId: params.ownerTediId,
				title: params.title,
				description: params.goal,
				successCriteria:
					"Runs at least daily, and each run delivers new Work, comments or Output revisions toward the goal.",
				type: "standing",
				createdAt: new Date().toISOString(),
			});
			return objective.id;
		},
		async createProject(params) {
			const project = await createProject(db, {
				id: crypto.randomUUID(),
				orgId,
				key: params.key,
				name: params.name,
				description: params.goal,
				leadTediId: params.ownerTediId,
				objectiveId: params.objectiveId,
				metadata: params.metadata,
				createdAt: new Date().toISOString(),
			});
			return { id: project.id, key: project.key };
		},
		async bindProject(params) {
			const project = await getProjectByIdForOrganization(
				db,
				orgId,
				params.projectId,
			);
			if (!project) {
				throw createError(ErrorCodes.NOT_FOUND, "Factory project not found");
			}
			const metadata: Record<string, JsonValue> = {
				...(project.metadata ?? {}),
				...params.metadata,
			};
			const updatedAt = new Date().toISOString();
			try {
				await updateProject(db, project, {
					metadata,
					updatedAt,
					...(params.objectiveId ? { objectiveId: params.objectiveId } : {}),
				});
			} catch (error) {
				// Work already links the project, so its objective is fixed; the
				// binding still records the factory's own objective.
				if (!(error instanceof ProjectPurposeError) || !params.objectiveId) {
					throw error;
				}
				await updateProject(db, project, { metadata, updatedAt });
			}
		},
		async createHealthItem(params) {
			const item = await createWorkItem(db, {
				id: crypto.randomUUID(),
				orgId,
				title: params.title,
				description: params.description,
				workKind: "operations",
				priority: "normal",
				accountableOwnerType: "tedi",
				accountableOwnerId: params.ownerTediId,
				objectiveId: params.objectiveId,
				workClass: "objective",
				projectId: params.projectId,
				sourceIntentId: params.sourceIntentId,
				metadata: { factory: params.slug, role: "health" },
				createdAt: new Date().toISOString(),
			});
			return item.id;
		},
		async createLaneSkill(params) {
			const { entry } = await createSkillFromInput(context, orgId, {
				title: params.title,
				slug: params.slug,
				description: params.description,
				summary: params.summary,
				content: params.content,
				files: params.files,
				tediId: params.ownerTediId,
				audience: ["tedi"],
				tags: ["factory"],
				validate: "error",
				// Every lane from one template looks alike; that is not a duplicate.
				force: true,
			});
			return { id: entry.id, lifecycleState: entry.lifecycleState };
		},
		async activateLaneSkill(skillId) {
			const existing = await getSkillEntry(db, skillId, orgId);
			if (!existing) {
				throw createError(ErrorCodes.NOT_FOUND, "Lane skill not found");
			}
			// canActivate proved a signed-in human or operator key, the same
			// authority improve_skills requires for a forced activation. The
			// pace-layer eval gate still applies to a forced activation.
			try {
				await updateSkillEntryGated(
					context,
					skillId,
					{ lifecycleState: "active", revision: existing.revision + 1 },
					{ force: true, forceAuthority: { kind: "operator" } },
				);
			} catch (error) {
				if (
					error instanceof ORPCError &&
					isRecord(error.cause) &&
					error.cause.rule === "pace_layer_requires_eval"
				) {
					return {
						lifecycleState: existing.lifecycleState,
						nextFireAt: null,
						refused: error.message,
					};
				}
				throw error;
			}
			const updated = await getSkillEntry(db, skillId, orgId);
			if (!updated) {
				throw createError(ErrorCodes.NOT_FOUND, "Lane skill not found");
			}
			await syncSkillScheduleProjection(
				context,
				updated,
				validatedSkillSchedule(updated.content, updated.tediId),
			);
			const schedule = await getSkillSchedule(db, skillId, orgId);
			return {
				lifecycleState: updated.lifecycleState,
				nextFireAt: schedule?.nextFireAt ?? null,
			};
		},
	};
}

export const createFactoryProcedure = factoriesOs.createFactory
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgIdOrInput(context, input.organizationId);
		try {
			const executor = await factoryApprovalContext(
				context,
				"projects.create_factory",
				input,
			);
			return await buildFactory(factoryStore(executor, orgId), input);
		} catch (error) {
			if (error instanceof FactoryBuildError) {
				throw createError(
					error.code === "CONFLICT"
						? ErrorCodes.CONFLICT
						: ErrorCodes.BAD_REQUEST,
					error.message,
				);
			}
			if (error instanceof ProjectPurposeError) {
				throw createError(ErrorCodes.CONFLICT, error.message);
			}
			throw error;
		}
	});

export const inspectFactoryHealthProcedure = factoriesOs.inspectFactoryHealth
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgIdOrInput(context, input.organizationId);
		const now = new Date();
		const all = await listFactoryHealth(context.db, {
			orgId,
			now,
			runLimit: input.runs,
			artifactBucket: context.env.SKILL_ARTIFACTS,
		});
		const wanted = input.factory?.trim();
		const data = wanted
			? all.filter((entry) => entry.slug === wanted || entry.skillId === wanted)
			: all;
		if (wanted && data.length === 0) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				`No factory "${wanted}": it is neither a factory slug nor a scheduled skill id. An archived lane is not listed; omit the slug to list every factory.`,
			);
		}
		return { data, checkedAt: now.toISOString() };
	});

async function controlFactory(
	context: BaseContext,
	input: { organizationId?: string; factory: string },
	action: "paused" | "resumed" | "archived",
) {
	const operation =
		action === "paused" ? "pause" : action === "resumed" ? "resume" : "archive";
	context = await factoryApprovalContext(
		context,
		`projects.${operation}_factory`,
		input,
	);
	const orgId = requireOrgIdOrInput(context, input.organizationId);
	const lanes = await listFactoryHealth(context.db, {
		orgId,
		now: new Date(),
		runLimit: 1,
	});
	const lane = lanes.find((row) => row.slug === input.factory);
	if (!lane)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Factory not found; archived lanes stay retired.",
		);
	const skill = await getSkillEntry(context.db, lane.skillId, orgId);
	if (!skill)
		throw createError(ErrorCodes.NOT_FOUND, "Factory lane skill not found");
	const client = createRouterClient({ improve: skillsImprove }, { context });
	if (action === "archived") {
		const users = await listSkillUsers(context.db, {
			orgId,
			skillId: skill.id,
		});
		// Every factory user here is bound to this lane's skill. Older bindings
		// carry no slug, so a single binding is this factory; with several, only
		// an exact slug match is, and anything ambiguous still refuses.
		const factoryUsers = users.filter((user) => user.kind === "factory");
		const ownFactories =
			factoryUsers.length === 1
				? factoryUsers
				: factoryUsers.filter((user) => user.factorySlug === lane.slug);
		await client.improve({
			id: skill.id,
			lifecycleState: "archived",
			// Retiring the factory is what stops its own schedule and lane;
			// any other user of the skill still refuses the archive.
			acknowledgeUsedBy: users
				.filter(
					(user) =>
						user.kind === "schedule" ||
						(ownFactories.length === 1 && user.key === ownFactories[0]!.key),
				)
				.map((user) => user.key),
		});
	} else {
		let content: string;
		try {
			content = setFactoryScheduleEnabled(
				skill.content ?? "",
				action === "resumed",
			);
		} catch (error) {
			throw createErrorWithData(
				ErrorCodes.BAD_REQUEST,
				`Skill manifest cannot be edited in place: ${error instanceof Error ? error.message : String(error)}`,
				{ code: "SKILL_SCHEDULE_MANIFEST_INVALID", skillId: skill.id },
			);
		}
		await client.improve({
			id: skill.id,
			content,
			revisionReasoning: `${action === "paused" ? "Pause" : "Resume"} factory ${input.factory}.`,
		});
	}
	const schedule = await getSkillSchedule(context.db, skill.id, orgId);
	return {
		slug: lane.slug,
		skillId: skill.id,
		action,
		scheduleEnabled: schedule?.enabled ?? false,
		nextFireAt: schedule?.enabled ? schedule.nextFireAt : null,
	};
}

export const pauseFactoryProcedure = factoriesOs.pauseFactory
	.use(AUTHZ.tedisWrite)
	.handler(({ context, input }) => controlFactory(context, input, "paused"));
export const resumeFactoryProcedure = factoriesOs.resumeFactory
	.use(AUTHZ.tedisWrite)
	.handler(({ context, input }) => controlFactory(context, input, "resumed"));
export const archiveFactoryProcedure = factoriesOs.archiveFactory
	.use(AUTHZ.tedisWrite)
	.handler(({ context, input }) => controlFactory(context, input, "archived"));
