import { eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { projects as d1Projects } from "../../schema/projects";
import { tediObjectives as d1TediObjectives } from "../../schema/tedi-objectives";
import type { WorkItemClass } from "../../schema/work-item-enums";
import type { WorkItem } from "../../schema/work-items";
import {
	acceptanceRenewedPurposeExpiry,
	activePurposeContext,
	DEFAULT_PURPOSE_EXCEPTION_TTL_MS,
	hasActivePurposeContext,
	purposeBoundingParent,
	WORK_ITEM_PURPOSE_EXCEPTION_MAX_MS,
	workItemPurposeFor,
} from "./purpose-context";

export {
	acceptanceRenewedPurposeExpiry,
	activePurposeContext,
	DEFAULT_PURPOSE_EXCEPTION_TTL_MS,
	hasActivePurposeContext,
	purposeBoundingParent,
	WORK_ITEM_PURPOSE_EXCEPTION_MAX_MS,
	workItemPurposeFor,
};

export class WorkItemProjectError extends Error {
	constructor(
		readonly code: "not_found" | "wrong_org",
		message: string,
	) {
		super(message);
		this.name = "WorkItemProjectError";
	}
}

export class WorkItemPurposeError extends Error {
	constructor(
		readonly code:
			| "context_conflict"
			| "context_required"
			| "objective_not_found"
			| "objective_wrong_org"
			| "objective_inactive"
			| "exception_invalid",
		message: string,
	) {
		super(message);
		this.name = "WorkItemPurposeError";
	}
}

export async function assertValidWorkItemProject(
	db: DbClient,
	params: { orgId: string; projectId: string },
): Promise<{ key: string; objectiveId: string | null }> {
	const projects = coreTable(db, d1Projects);
	const rows = await db
		.select({
			orgId: projects.orgId,
			key: projects.key,
			objectiveId: projects.objectiveId,
		})
		.from(projects)
		.where(eq(projects.id, params.projectId))
		.limit(1);
	const project = rows[0];
	if (!project) {
		throw new WorkItemProjectError(
			"not_found",
			`Project ${params.projectId} not found`,
		);
	}
	if (project.orgId !== params.orgId) {
		throw new WorkItemProjectError(
			"wrong_org",
			"Project belongs to a different organization",
		);
	}
	return { key: project.key, objectiveId: project.objectiveId };
}

/** Throws unless the objective exists in this organization. */
export async function requireOrgObjective(
	db: DbClient,
	params: { orgId: string; objectiveId: string },
): Promise<void> {
	const tediObjectives = coreTable(db, d1TediObjectives);
	const row = (
		await db
			.select({ orgId: tediObjectives.orgId })
			.from(tediObjectives)
			.where(eq(tediObjectives.id, params.objectiveId))
			.limit(1)
	)[0];
	if (!row)
		throw new WorkItemPurposeError(
			"objective_not_found",
			"Objective not found",
		);
	if (row.orgId !== params.orgId)
		throw new WorkItemPurposeError(
			"objective_wrong_org",
			"Objective belongs to a different organization",
		);
}

export type PurposeParent = Pick<
	WorkItem,
	"id" | "objectiveId" | "workClass" | "purposeExceptionExpiresAt" | "projectId"
>;

export async function resolveWorkItemPurpose(
	db: DbClient,
	params: {
		orgId: string;
		now: string;
		objectiveId?: string | null;
		workClass?: WorkItemClass | null;
		purposeExceptionExpiresAt?: string | null;
		parent?: PurposeParent | null;
		project?: { key?: string; objectiveId: string | null } | null;
		/**
		 * Accept an already-stored expiry that has lapsed, instead of re-asserting
		 * it. Set ONLY when the caller supplied no purpose field and the value is
		 * therefore the row's own, carried forward unchanged.
		 *
		 * Freshness is an assertion about work someone is presenting for admission NOW.
		 * Re-judging a value the caller never touched turns every later edit into a
		 * purpose renewal, and combined with the children-immutability rule it made
		 * a parent with a lapsed window permanently uneditable — not even
		 * `projectId` could be set on it (4 rows stranded during the org-wide
		 * project backfill: 924d699c, 219e0688, cdd862b0, 6863dd81). A lapsed
		 * window still keeps the item out of the admission queue because
		 * `activePurposeContext` is the purpose eligibility predicate.
		 */
		allowStoredExpiry?: boolean;
	},
): Promise<{
	objectiveId: string | null;
	workClass: WorkItemClass;
	purposeExceptionExpiresAt: string | null;
}> {
	const parentOperationalClass =
		params.parent?.workClass && params.parent.workClass !== "objective"
			? params.parent.workClass
			: null;
	const objectiveSources = [
		params.objectiveId,
		params.parent?.objectiveId,
		params.project?.objectiveId,
	].filter((value): value is string => Boolean(value));
	const distinctObjectives = [...new Set(objectiveSources)];
	if (distinctObjectives.length > 1) {
		throw new WorkItemPurposeError(
			"context_conflict",
			`PURPOSE_CONFLICT: objectiveId=${params.objectiveId ?? "none"}, parent ${params.parent?.id ?? "none"} objectiveId=${params.parent?.objectiveId ?? "none"}, project ${params.project?.key ?? "(unspecified)"} objectiveId=${params.project?.objectiveId ?? "none"}. Set --objective to the inherited objective, or omit --objective; parent and project must reference the same objective.`,
		);
	}

	const objectiveId = distinctObjectives[0] ?? null;
	if (objectiveId) {
		// Operational defaults yield to inherited objectives; an explicit objective
		// plus expiry or an operational parent is still a contradictory purpose.
		if (
			parentOperationalClass ||
			(params.objectiveId && params.purposeExceptionExpiresAt)
		) {
			throw new WorkItemPurposeError(
				"context_conflict",
				parentOperationalClass
					? `PURPOSE_CONFLICT: parent ${params.parent!.id} has operational class ${parentOperationalClass}, but the requested objective is ${objectiveId}. Omit --objective and use a project without an objective, or choose an objective-linked parent.`
					: `PURPOSE_CONFLICT: explicit objective ${objectiveId} cannot carry expiry ${params.purposeExceptionExpiresAt}. Omit --class and --expires for objective work.`,
			);
		}
		const tediObjectives = coreTable(db, d1TediObjectives);
		const rows = await db
			.select({ orgId: tediObjectives.orgId, status: tediObjectives.status })
			.from(tediObjectives)
			.where(eq(tediObjectives.id, objectiveId))
			.limit(1);
		const objective = rows[0];
		if (!objective) {
			throw new WorkItemPurposeError(
				"objective_not_found",
				`Objective ${objectiveId} not found`,
			);
		}
		if (objective.orgId !== params.orgId) {
			throw new WorkItemPurposeError(
				"objective_wrong_org",
				"Objective belongs to a different organization",
			);
		}
		if (objective.status !== "active") {
			throw new WorkItemPurposeError(
				"objective_inactive",
				`Objective ${objectiveId} is ${objective.status}; Work purpose requires an active objective`,
			);
		}
		return {
			objectiveId,
			workClass: "objective",
			purposeExceptionExpiresAt: null,
		};
	}

	if (params.workClass === "objective") {
		throw new WorkItemPurposeError(
			"context_required",
			"PURPOSE_REQUIRED: workClass=objective requires an objectiveId, objective-linked parent, or objective-linked project",
		);
	}
	if (
		parentOperationalClass &&
		params.workClass &&
		params.workClass !== parentOperationalClass
	) {
		throw new WorkItemPurposeError(
			"context_conflict",
			"PURPOSE_CONFLICT: a child operational class must agree with its parent",
		);
	}
	// A project without an objective is still a declared home for the work, so
	// filing into it defaults to bounded maintenance rather than failing
	// approval of a create that never named a class.
	const workClass =
		params.workClass ??
		parentOperationalClass ??
		(params.project ? "maintenance" : null);
	const purposeExceptionExpiresAt =
		params.purposeExceptionExpiresAt ??
		params.parent?.purposeExceptionExpiresAt ??
		(workClass
			? new Date(
					Date.parse(params.now) + DEFAULT_PURPOSE_EXCEPTION_TTL_MS,
				).toISOString()
			: null);
	if (!workClass || !purposeExceptionExpiresAt) {
		throw new WorkItemPurposeError(
			"context_required",
			"PURPOSE_REQUIRED: new work needs an objective context or a maintenance/incident/hygiene class with a bounded expiry",
		);
	}
	const nowMs = Date.parse(params.now);
	const expiryMs = Date.parse(purposeExceptionExpiresAt);
	// A malformed value is always rejected; only the WINDOW bounds are waived for
	// a carried-forward expiry, because those bounds judge a fresh assertion.
	const boundsViolated =
		!params.allowStoredExpiry &&
		(expiryMs <= nowMs ||
			expiryMs > nowMs + WORK_ITEM_PURPOSE_EXCEPTION_MAX_MS);
	if (!Number.isFinite(nowMs) || !Number.isFinite(expiryMs) || boundsViolated) {
		throw new WorkItemPurposeError(
			"exception_invalid",
			"PURPOSE_EXCEPTION_INVALID: operational work must expire in the future and no more than 30 days from the write",
		);
	}
	const parentExpiryMs = params.parent?.purposeExceptionExpiresAt
		? Date.parse(params.parent.purposeExceptionExpiresAt)
		: null;
	if (
		parentExpiryMs !== null &&
		Number.isFinite(parentExpiryMs) &&
		expiryMs > parentExpiryMs
	) {
		throw new WorkItemPurposeError(
			"context_conflict",
			"PURPOSE_CONFLICT: a child operational exception cannot outlive its parent",
		);
	}
	return { objectiveId: null, workClass, purposeExceptionExpiresAt };
}
