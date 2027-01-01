/**
 * Tedi Objectives Router
 * Mission directives
 *
 * REST Endpoints:
 * POST   /tedi-objectives                        - Create objective (authenticated + org scoped)
 * GET    /tedi-objectives                        - List objectives (authenticated + org scoped)
 * GET    /tedi-objectives/{id}                   - Get objective (authenticated + org scoped)
 * PATCH  /tedi-objectives/{id}                   - Update objective (authenticated + org scoped)
 * DELETE /tedi-objectives/{id}                   - Delete objective (authenticated + org scoped)
 */

import { implement } from "@orpc/server";
import {
	DEFAULT_STANDING_OBJECTIVE_GATE_CONFIG,
	type Objective,
	tediObjectivesContract,
} from "@tedix/api-contract/contracts/tedi-objectives";
import {
	GOAL_METRIC_READING_LIMIT,
	type GoalMetric,
	type GoalMetricChange,
} from "@tedix/api-contract/schemas/goal-metric";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";
import { getPurposeCharterById } from "@tedix/db/queries/organization-purpose/charter-revisions";
import {
	createObjective,
	deleteObjective,
	getObjectiveById,
	listObjectives,
	updateObjective,
} from "@tedix/db/queries/tedi-objectives";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { toJsonRecord } from "@tedix/db/utils/json";

import { getRequestOrganizationMembership } from "../org-membership";
import { requireOrgId, requireOrgIdOrInput } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	skipOutputValidation,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { hasEarnedDelegationGovernanceAuthority } from "./earned-delegation-access";

function optionalJsonRecord(
	value: Record<string, unknown> | undefined,
): ReturnType<typeof toJsonRecord> | undefined {
	return value === undefined ? undefined : toJsonRecord(value);
}

const objectivesOs = implement(tediObjectivesContract).$context<BaseContext>();
const authOs = objectivesOs.use(withAuth);

function canMutateObjectiveAuthority(context: BaseContext): boolean {
	return hasEarnedDelegationGovernanceAuthority(context);
}

const SAFE_UNTRUSTED_GATE = {
	...DEFAULT_STANDING_OBJECTIVE_GATE_CONFIG,
	autonomyLevel: "supervised" as const,
	gateType: "always" as const,
	currentStreak: 0,
	lastGraduatedAt: null,
};

type GoalOwner = Pick<Objective, "accountableOwnerType" | "accountableOwnerId">;
type GoalOwnerInput = Partial<GoalOwner>;

async function requestedGoalOwner(
	context: BaseContext,
	orgId: string,
	{ accountableOwnerType, accountableOwnerId }: GoalOwnerInput,
): Promise<GoalOwner | undefined> {
	if (accountableOwnerType === undefined && accountableOwnerId === undefined)
		return undefined;
	if (!accountableOwnerType || !accountableOwnerId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Supply both the goal owner type and ID",
		);
	}
	if (
		!canMutateObjectiveAuthority(context) ||
		context.externalAgentPrincipalId
	) {
		throw createError(ErrorCodes.FORBIDDEN, "Cannot assign the goal owner");
	}
	if (accountableOwnerType === "user") {
		const member = await getMemberByCanonicalUserId(
			context.db,
			orgId,
			accountableOwnerId,
		);
		if (member?.status !== "active" || member.kind !== "human") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The goal owner must be an active person in this organization",
			);
		}
	} else if (accountableOwnerType === "tedi") {
		const tedi = await getTediByIdForOrganization(
			context.db,
			accountableOwnerId,
			orgId,
		);
		if (!tedi || tedi.retiredAt) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The goal owner must be an active tedi in this organization",
			);
		}
	}
	// Team labels follow the Work Item owner rule: there is no principal registry.
	return { accountableOwnerType, accountableOwnerId };
}

async function defaultGoalOwner(
	context: BaseContext,
	orgId: string,
	tediId?: string,
): Promise<GoalOwner> {
	if (tediId)
		return { accountableOwnerType: "tedi", accountableOwnerId: tediId };
	const subject = context.user?.sub;
	if (
		context.authType === "user" &&
		subject &&
		!context.externalAgentPrincipalId
	) {
		const member = await getRequestOrganizationMembership(
			context,
			orgId,
			subject,
			context.oidcScopes ? { canonicalUserId: subject } : undefined,
		);
		if (member?.status === "active" && member.kind === "human" && member.userId)
			return {
				accountableOwnerType: "user",
				accountableOwnerId: member.userId,
			};
	}
	throw createError(
		ErrorCodes.BAD_REQUEST,
		"An accountable goal owner is required",
	);
}

async function assertObjectiveAccess(
	context: BaseContext,
	objectiveId: string,
): Promise<NonNullable<Awaited<ReturnType<typeof getObjectiveById>>>> {
	const orgId = requireOrgId(context);
	const objective = await getObjectiveById(context.db, objectiveId, orgId);
	if (!objective) {
		throw createError(ErrorCodes.NOT_FOUND, "Objective not found");
	}

	return objective;
}

async function assertTediAccess(
	context: BaseContext,
	tediId: string,
	orgId: string,
): Promise<void> {
	const tedi = await getTediByIdForOrganization(context.db, tediId, orgId);
	if (!tedi) {
		throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	}
}

async function assertPurposeCharterAccess(
	context: BaseContext,
	purposeCharterId: string,
	orgId: string,
): Promise<void> {
	const charter = await getPurposeCharterById(
		context.db,
		purposeCharterId,
		orgId,
	);
	if (!charter) {
		throw createError(ErrorCodes.NOT_FOUND, "Purpose Charter not found");
	}
}

const createProcedure = authOs.create
	.use(AUTHZ.objectiveWrite)
	.handler(async ({ input, context }) => {
		const id = crypto.randomUUID();
		const orgId = requireOrgIdOrInput(context, input.orgId);
		if (input.tediId) await assertTediAccess(context, input.tediId, orgId);
		if (input.purposeCharterId) {
			await assertPurposeCharterAccess(context, input.purposeCharterId, orgId);
		}

		const trustedAuthorityWriter = canMutateObjectiveAuthority(context);
		const owner =
			(await requestedGoalOwner(context, orgId, input)) ??
			(await defaultGoalOwner(context, orgId, input.tediId));
		const objective = await createObjective(context.db, {
			id,
			tediId: input.tediId,
			...owner,
			orgId,
			purposeCharterId: input.purposeCharterId,
			title: input.title,
			description: input.description,
			approach: input.approach,
			successCriteria: input.successCriteria,
			constraints: input.constraints,
			type: input.type,
			riskLevel: input.riskLevel,
			priority: input.priority,
			gateConfig: optionalJsonRecord(
				trustedAuthorityWriter ? input.gateConfig : SAFE_UNTRUSTED_GATE,
			),
			budgetConfig: optionalJsonRecord(
				trustedAuthorityWriter ? input.budgetConfig : undefined,
			),
			createdAt: new Date().toISOString(),
		});

		return objective;
	});

const listProcedure = authOs.list
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);

		if (input?.tediId) {
			await assertTediAccess(context, input.tediId, orgId);
		}

		const limit = input?.limit ?? 50;
		const offset = input?.offset ?? 0;

		const { data, total } = await listObjectives(context.db, {
			orgId: orgId ?? undefined,
			tediId: input?.tediId,
			status: input?.status,
			type: input?.type,
			riskLevel: input?.riskLevel,
			limit,
			offset,
		});

		return {
			data,
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + limit < total,
			},
		};
	});

const getByIdProcedure = authOs.getById
	.use(AUTHZ.objectiveRead)
	.handler(async ({ input, context }) => {
		return assertObjectiveAccess(context, input.id);
	});

function nextGoalMetric(
	current: GoalMetric | null,
	change: GoalMetricChange,
	now: string,
): GoalMetric {
	if ((current?.revision ?? null) !== change.expectedRevision) {
		throw createError(
			ErrorCodes.CONFLICT,
			"The goal measurement changed. Reload before saving.",
		);
	}
	const revision = crypto.randomUUID();
	if (change.action === "setPlan") {
		const readings = current?.readings ?? [];
		if (
			current &&
			readings.length &&
			(current.plan.unit !== change.plan.unit ||
				readings.some(({ date }) => date < change.plan.baselineDate))
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Keep the reading unit and a baseline date on or before every saved reading.",
			);
		}
		return { revision, plan: change.plan, readings };
	}
	if (!current)
		throw createError(ErrorCodes.BAD_REQUEST, "Set a measurement plan first.");
	const { reading } = change;
	if (
		reading.date < current.plan.baselineDate ||
		reading.date > now.slice(0, 10)
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Use a reading date between the baseline date and today (UTC).",
		);
	}
	const previous = current.readings.find(({ date }) => date === reading.date);
	if (!previous && current.readings.length >= GOAL_METRIC_READING_LIMIT) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The goal has reached its dated reading limit.",
		);
	}
	const readings = current.readings.filter(({ date }) => date !== reading.date);
	readings.push({
		...reading,
		source: current.plan.source,
		recordedAt: now,
		origin: "manual",
	});
	readings.sort((a, b) => b.date.localeCompare(a.date));
	return { revision, plan: current.plan, readings };
}

const updateProcedure = authOs.update
	.use(AUTHZ.objectiveWrite)
	.handler(async ({ input, context }) => {
		const existing = await assertObjectiveAccess(context, input.id);
		if (
			!canMutateObjectiveAuthority(context) &&
			(input.gateConfig !== undefined ||
				input.budgetConfig !== undefined ||
				input.riskLevel !== undefined)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a user or organization API key may change objective authority, budget, or risk policy",
			);
		}
		if (input.purposeCharterId) {
			await assertPurposeCharterAccess(
				context,
				input.purposeCharterId,
				existing.orgId,
			);
		}

		const now = new Date().toISOString();
		const change = input.metricChange;
		if (change && (existing.status === "failed" || input.status === "failed")) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A retired goal cannot be measured.",
			);
		}
		const metricWrite = change && {
			expectedRevision: change.expectedRevision,
			metric: nextGoalMetric(existing.metric ?? null, change, now),
		};
		const completedAt =
			input.status === "completed" || input.status === "failed"
				? now
				: undefined;

		const owner = await requestedGoalOwner(context, existing.orgId, input);
		const updated = await updateObjective(
			context.db,
			input.id,
			{
				owner,
				purposeCharterId: input.purposeCharterId,
				title: input.title,
				description: input.description,
				approach: input.approach,
				successCriteria: input.successCriteria,
				constraints: input.constraints,
				status: input.status,
				riskLevel: input.riskLevel,
				priority: input.priority,
				gateConfig: optionalJsonRecord(input.gateConfig),
				budgetConfig: optionalJsonRecord(input.budgetConfig),
				progress: optionalJsonRecord(input.progress),
				metricWrite,
				updatedAt: now,
				completedAt,
			},
			existing.orgId,
		);

		if (!updated) {
			if (metricWrite) {
				throw createError(
					ErrorCodes.CONFLICT,
					"The goal measurement changed. Reload before saving.",
				);
			}
			throw createError(ErrorCodes.NOT_FOUND, "Objective not found");
		}

		return updated;
	});

const deleteProcedure = authOs.delete
	.use(AUTHZ.objectiveWrite)
	.handler(async ({ input, context }) => {
		await assertObjectiveAccess(context, input.id);

		await deleteObjective(context.db, input.id, new Date().toISOString());
		return { success: true as const, deletedId: input.id };
	});

export const tediObjectivesContractRouter = objectivesOs.router({
	create: createProcedure,
	list: skipOutputValidation(listProcedure),
	getById: skipOutputValidation(getByIdProcedure),
	update: updateProcedure,
	delete: deleteProcedure,
});
