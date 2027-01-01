/**
 * Projects Router
 *
 * An organization-scoped project groups an area or engagement. Work Items stay
 * the canonical coordination object; a project groups them through
 * `work_items.projectId` and exposes a rollup.
 *
 * REST Endpoints:
 * POST   /projects              - Create project (org scoped, unique key)
 * PATCH  /projects/{id}         - Update project
 * POST   /projects/{id}/archive - Soft-archive project (audit-preserving)
 * GET    /projects              - List projects (flat, status-filtered)
 * GET    /projects/{id}         - Get project
 * GET    /projects/{id}/rollup  - Project rollup (status/type counts + headline items)
 * GET    /projects/portfolio    - Every project with its card counts, next item, health
 * GET    /projects/factory-scoreboard - Each loop and Blueprint with 7-day runs, Outputs, Work
 * POST   /projects/factories     - Build a factory from a goal (project-factories.ts)
 * GET    /projects/factory-health - One verdict per factory (project-factories.ts)
 */

import { implement } from "@orpc/server";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { projectMetadataForUpdate } from "../../lib/project-metadata";
import { projectsContract } from "@tedix/api-contract/contracts/projects";
import { announceCommittedSupervisorChange } from "@tedix/db/core-store/work-change";
import {
	archiveProject,
	restoreProject,
	createProject,
	getProjectById,
	getProjectByKey,
	listProjects,
	updateProject,
} from "@tedix/db/queries/projects/crud";
import {
	getProjectRollup,
	listProjectPortfolio,
} from "@tedix/db/queries/projects/rollups";
import { ProjectPurposeError } from "@tedix/db/queries/projects/purpose";
import { getObjectiveById } from "@tedix/db/queries/tedi-objectives";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import {
	pauseFactoryProcedure,
	resumeFactoryProcedure,
	archiveFactoryProcedure,
	createFactoryProcedure,
	inspectFactoryHealthProcedure,
} from "./project-factories";
import { toJsonRecord } from "@tedix/db/utils/json";
import { keyedRowId, taskImportProjectId } from "../keyed-create";
import { requireOrgIdOrInput } from "../org-scope";
import { assertRowDependentsClear } from "../row-dependents";
import { AUTHZ, withQuotedReadsWithheld } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	skipOutputValidation,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { assertProjectAccess } from "./project-access";
import {
	getContinuityProcedure,
	getFactoryScoreboardProcedure,
	getTodayTotalsProcedure,
	listHealthJudgmentsProcedure,
	recordHealthJudgmentProcedure,
} from "./project-health";
import { requireOwnerAdminWorkItemAuthor } from "./work-items/access-guards";
import {
	assertProjectReviewRuleChange,
	assertWorkOperatorGrant,
} from "./work-items/operator-policy";
import { assertSpecificationContributorGrant } from "./work-items/specification-policy";
import { assertWorkTriageGrant } from "./work-items/triage-policy";
import { requireProposalTriageOwner } from "./work-items/triage-policy";

const projectsOs = implement(projectsContract).$context<BaseContext>();
const authOs = projectsOs.use(withAuth).use(withQuotedReadsWithheld);

/** Cross-org guard for an optional lead tedi reference. */
async function assertLeadTediInOrg(
	context: BaseContext,
	orgId: string,
	leadTediId: string,
): Promise<void> {
	const tedi = await getTediById(context.db, leadTediId);
	if (!tedi) {
		throw createError(ErrorCodes.BAD_REQUEST, "Lead tedi not found");
	}
	if (tedi.organizationId !== orgId) {
		throw createError(ErrorCodes.FORBIDDEN, "Lead tedi is out of scope");
	}
}

/** Cross-org guard for an optional objective reference. */
async function assertObjectiveInOrg(
	context: BaseContext,
	orgId: string,
	objectiveId: string,
): Promise<void> {
	const objective = await getObjectiveById(context.db, objectiveId);
	if (!objective) {
		throw createError(ErrorCodes.BAD_REQUEST, "Objective not found");
	}
	if (objective.orgId !== orgId) {
		throw createError(ErrorCodes.FORBIDDEN, "Objective is out of scope");
	}
}

const createProcedure = authOs.create
	.use(AUTHZ.objectiveWrite)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgIdOrInput(context, input.organizationId);
		await assertSpecificationContributorGrant(
			context,
			orgId,
			undefined,
			input.metadata?.workSpecificationContributors,
		);

		await assertWorkOperatorGrant(
			context,
			orgId,
			undefined,
			input.metadata?.workOperators,
		);
		await assertWorkTriageGrant(
			context,
			orgId,
			undefined,
			input.metadata?.workTriage,
		);
		if (input.metadata?.workProposalTriage !== undefined)
			await requireProposalTriageOwner(context, orgId);
		// A keyed create names its row, so a repeated send finds the first one.
		const keyedId = input.taskImportId
			? await taskImportProjectId(orgId, input.taskImportId)
			: input.idempotencyKey
				? await keyedRowId(context, "project", orgId, input.idempotencyKey)
				: undefined;
		const savedForKey = async () => {
			if (!keyedId) return undefined;
			const saved = await getProjectById(context.db, keyedId);
			return saved?.orgId === orgId ? saved : undefined;
		};
		const saved = await savedForKey();
		if (saved) return saved;
		const existing = await getProjectByKey(context.db, orgId, input.key);
		if (existing) {
			// The same key arriving twice at once may have saved it just now.
			const first = await savedForKey();
			if (first) return first;
			throw createError(
				ErrorCodes.CONFLICT,
				`Project key "${input.key}" already exists in this organization`,
			);
		}
		if (input.leadTediId) {
			await assertLeadTediInOrg(context, orgId, input.leadTediId);
		}
		if (input.objectiveId) {
			await assertObjectiveInOrg(context, orgId, input.objectiveId);
		}

		return createProject(context.db, {
			id: keyedId ?? crypto.randomUUID(),
			orgId,
			key: input.key,
			name: input.name,
			description: input.description,
			status: input.status,
			leadTediId: input.leadTediId,
			ownerUserId: input.ownerUserId,
			objectiveId: input.objectiveId,
			targetDate: input.targetDate,
			metadata: projectMetadataForUpdate(
				null,
				input.metadata === undefined ? undefined : toJsonRecord(input.metadata),
			),
			createdAt: new Date().toISOString(),
		}).catch(async (error: unknown) => {
			const first = await savedForKey();
			if (first) return first;
			throw error;
		});
	});

const updateProcedure = authOs.update
	.use(AUTHZ.objectiveWrite)
	.handler(async ({ input, context }) => {
		const existing = await assertProjectAccess(context, input.id);
		if (input.metadata?.workProposalTriage !== undefined)
			await requireProposalTriageOwner(context, existing.orgId);
		await assertSpecificationContributorGrant(
			context,
			existing.orgId,
			existing.metadata?.workSpecificationContributors,
			input.metadata?.workSpecificationContributors,
		);
		await assertWorkOperatorGrant(
			context,
			existing.orgId,
			existing.metadata?.workOperators,
			input.metadata?.workOperators,
		);
		await assertWorkTriageGrant(
			context,
			existing.orgId,
			existing.metadata?.workTriage,
			input.workTriage,
		);
		await assertProjectReviewRuleChange(
			context,
			existing.orgId,
			existing.metadata?.reviewRule,
			input.metadata?.reviewRule,
		);
		if (
			input.workTriage &&
			input.workTriage.tediId !==
				(input.leadTediId === undefined
					? existing.leadTediId
					: input.leadTediId)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Work triage may only be granted to the current project lead",
			);
		if (input.leadTediId) {
			await assertLeadTediInOrg(context, existing.orgId, input.leadTediId);
		}
		if (input.objectiveId) {
			await assertObjectiveInOrg(context, existing.orgId, input.objectiveId);
		}

		let updated: Awaited<ReturnType<typeof updateProject>>;
		try {
			updated = await updateProject(context.db, existing, {
				name: input.name,
				description: input.description,
				status: input.status,
				leadTediId: input.leadTediId,
				ownerUserId: input.ownerUserId,
				objectiveId: input.objectiveId,
				targetDate: input.targetDate,
				workTriage: input.workTriage,
				metadata: projectMetadataForUpdate(
					existing.metadata,
					input.metadata === undefined
						? undefined
						: toJsonRecord(input.metadata),
				),
				updatedAt: new Date().toISOString(),
			});
		} catch (error) {
			if (error instanceof ProjectPurposeError) {
				throw createError(ErrorCodes.CONFLICT, error.message);
			}
			throw error;
		}
		if (!updated) {
			throw createError(ErrorCodes.BAD_REQUEST, "Failed to update project");
		}
		if (updated.objectiveId !== existing.objectiveId)
			announceCommittedSupervisorChange(updated.orgId);
		return updated;
	});

const archiveProcedure = authOs.archive
	.use(AUTHZ.objectiveWrite)
	.handler(async ({ input, context }) => {
		const project = await assertProjectAccess(context, input.id);
		await assertRowDependentsClear(
			context,
			{
				kind: "project",
				id: project.id,
				orgId: project.orgId,
				noun: "project",
				action: "archived",
			},
			input.acknowledgeDependents,
		);
		const archived = await archiveProject(
			context.db,
			project,
			new Date().toISOString(),
		);
		if (!archived) {
			throw createError(ErrorCodes.BAD_REQUEST, "Failed to archive project");
		}
		return archived;
	});

const restoreProcedure = authOs.restore
	.use(AUTHZ.objectiveWrite)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgIdOrInput(context);
		await requireOwnerAdminWorkItemAuthor(
			context,
			orgId,
			"Restoring a project",
		);
		const project = await assertProjectAccess(context, input.id);
		if (project.status !== "archived" && !project.archivedAt) return project;
		const restored = await restoreProject(context.db, {
			orgId,
			id: input.id,
			updatedAt: new Date().toISOString(),
		});
		if (!restored)
			throw createError(
				ErrorCodes.CONFLICT,
				"Project archive has no saved status or changed; re-read the project",
			);
		return restored;
	});

const listProcedure = authOs.list
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgIdOrInput(context, input?.organizationId);
		const limit = input?.limit ?? 50;
		const offset = input?.offset ?? 0;
		const excludeProjectId = await excludedAgentReviewProjectId(context, orgId);
		// The primary: the OS refetches this list right after a project write.
		const { data, total } = await listProjects(context.db, {
			orgId,
			...(excludeProjectId ? { excludeProjectId } : {}),
			status: input?.status,
			search: input?.search,
			ids: input?.ids,
			limit,
			offset,
		});
		return {
			data,
			pagination: { limit, offset, total, hasMore: offset + limit < total },
		};
	});

const getProcedure = authOs.get
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		const project = await assertProjectAccess(context, input.id);
		const objective = project.objectiveId
			? await getObjectiveById(context.db, project.objectiveId)
			: undefined;
		return {
			...project,
			objective:
				objective?.orgId === project.orgId
					? {
							id: objective.id,
							title: objective.title,
							priority: objective.priority,
						}
					: null,
		};
	});

const getRollupProcedure = authOs.getRollup
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		const project = await assertProjectAccess(context, input.id);
		const rollup = await getProjectRollup(context.db, {
			orgId: project.orgId,
			projectId: project.id,
		});
		return {
			...rollup,
			topLevelItems: rollup.topLevelItems.map(({ status, ...item }) => ({
				...item,
				disposition: status,
			})),
		};
	});

/**
 * A safety ceiling, not a page size: the Projects view promises every project.
 * At 100 it silently dropped every project past the hundredth key.
 */
export const PROJECT_PORTFOLIO_LIMIT = 1_000;

const getPortfolioProcedure = authOs.getPortfolio
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgIdOrInput(context, input?.organizationId);
		const excludeProjectId = await excludedAgentReviewProjectId(context, orgId);
		return listProjectPortfolio(context.db, {
			orgId,
			...(excludeProjectId ? { excludeProjectId } : {}),
			limit: PROJECT_PORTFOLIO_LIMIT,
		});
	});

export const projectsContractRouter = projectsOs.router({
	getTodayTotals: getTodayTotalsProcedure,
	getContinuity: getContinuityProcedure,
	create: createProcedure,
	update: updateProcedure,
	archive: archiveProcedure,
	restore: restoreProcedure,
	list: skipOutputValidation(listProcedure),
	get: getProcedure,
	getRollup: skipOutputValidation(getRollupProcedure),
	getPortfolio: skipOutputValidation(getPortfolioProcedure),
	getFactoryScoreboard: getFactoryScoreboardProcedure,
	createFactory: createFactoryProcedure,
	pauseFactory: pauseFactoryProcedure,
	resumeFactory: resumeFactoryProcedure,
	archiveFactory: archiveFactoryProcedure,
	inspectFactoryHealth: inspectFactoryHealthProcedure,
	recordHealthJudgment: recordHealthJudgmentProcedure,
	listHealthJudgments: listHealthJudgmentsProcedure,
});
