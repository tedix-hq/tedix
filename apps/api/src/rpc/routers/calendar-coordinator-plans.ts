import type { Implementer } from "@orpc/server";
import type { calendarCoordinatorContract } from "@tedix/api-contract/contracts/calendar-coordinator";
import * as ledger from "@tedix/db/queries/calendar-coordinator";
import type { ApplyStore } from "../../services/calendar-coordinator/apply";
import type { createCalendarApplyStore } from "../../services/calendar-coordinator/state";
import type { Plan, Receipt } from "../../services/calendar-coordinator/types";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireOrgId } from "../org-scope";

type Coordinator = Implementer<typeof calendarCoordinatorContract, BaseContext>;
type PlanOperation = "apply" | "previewCompensation" | "compensate" | "recover";
type PlanHandlerArgs<Operation extends PlanOperation> = Parameters<
	Parameters<Coordinator[Operation]["handler"]>[0]
>[0];

async function requireSavedPlanRow(
	db: Parameters<typeof ledger.getCalendarCoordinatorPlan>[0],
	scope: Parameters<typeof ledger.getCalendarCoordinatorPlan>[1],
	planId: string,
	missingMessage: string,
) {
	const row = await ledger.getCalendarCoordinatorPlan(db, scope, planId);
	if (!row) throw createError(ErrorCodes.NOT_FOUND, missingMessage);
	return row;
}

async function executeLeasedPlan(
	lease: Awaited<ReturnType<typeof createCalendarApplyStore>>,
	plan: Plan,
	execute: (store: ApplyStore) => Promise<Receipt>,
) {
	try {
		const receipt = await execute(lease.store);
		await lease.release(receipt);
		return receipt;
	} catch (error) {
		await lease.release({
			planId: plan.id,
			outcome: "conflict",
			mutations: [],
		});
		throw error;
	}
}

export async function applyCalendarPlan({
	context,
	input,
}: PlanHandlerArgs<"apply">) {
	const {
		loadCalendarConfig,
		resolveCalendarRoutes,
		createCalendarApplyStore,
	} = await import("../../services/calendar-coordinator/state");
	const { applyPlan } =
		await import("../../services/calendar-coordinator/apply");
	const { configuration, db } = await loadCalendarConfig(
		context,
		requireOrgId(context),
		input.id,
	);
	if (configuration.revision !== input.expectedRevision)
		throw createError(
			ErrorCodes.CONFLICT,
			"Calendar configuration revision changed",
		);
	const scope = {
		organizationId: configuration.organizationId,
		configurationId: input.id,
	};
	const row = await requireSavedPlanRow(
		db,
		scope,
		input.planId,
		"Calendar preview not found",
	);
	const plan = JSON.parse(row.plan) as Plan;
	const adapters = await resolveCalendarRoutes(context, configuration, true);
	const lease = await createCalendarApplyStore(context, configuration, plan);
	return executeLeasedPlan(lease, plan, (store) =>
		applyPlan(configuration, plan, adapters, store),
	);
}

export async function previewCalendarCompensation({
	context,
	input,
}: PlanHandlerArgs<"previewCompensation">) {
	const { calendarOwnerUser } =
		await import("../../services/calendar-coordinator/credentials");
	const { loadCalendarConfig, resolveCalendarRoutes } =
		await import("../../services/calendar-coordinator/state");
	const { previewCompensation } =
		await import("../../services/calendar-coordinator/compensation");
	const { configuration, db } = await loadCalendarConfig(
		context,
		requireOrgId(context),
		input.id,
	);
	if (configuration.ownerUserId !== calendarOwnerUser(context))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Owner and exact configuration revision required",
		);
	if (configuration.revision !== input.expectedRevision)
		throw createError(
			ErrorCodes.CONFLICT,
			"Owner and exact configuration revision required",
		);
	const scope = {
		organizationId: configuration.organizationId,
		configurationId: configuration.id,
	};
	const original = await requireSavedPlanRow(
		db,
		scope,
		input.planId,
		"Original calendar plan not found",
	);
	const mutations = (
		await ledger.listCalendarCoordinatorMutations(db, scope)
	).map((r) => JSON.parse(r.mutation));
	const plan = await previewCompensation(
		configuration,
		JSON.parse(original.plan),
		mutations,
		input.actionIds,
		await resolveCalendarRoutes(context, configuration, true),
	);
	await ledger.saveCalendarCoordinatorPlan(db, {
		id: plan.id,
		organizationId: configuration.organizationId,
		configurationId: configuration.id,
		configurationRevision: configuration.revision,
		plan: JSON.stringify(plan),
		createdAt: plan.createdAt,
	});
	return plan;
}

export async function compensateCalendarPlan({
	context,
	input,
}: PlanHandlerArgs<"compensate">) {
	const { calendarOwnerUser } =
		await import("../../services/calendar-coordinator/credentials");
	const {
		loadCalendarConfig,
		resolveCalendarRoutes,
		createCalendarApplyStore,
		disableCalendarMonitoring,
	} = await import("../../services/calendar-coordinator/state");
	const { applyCompensation } =
		await import("../../services/calendar-coordinator/compensation");
	const { configuration, db } = await loadCalendarConfig(
		context,
		requireOrgId(context),
		input.id,
	);
	if (configuration.ownerUserId !== calendarOwnerUser(context))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Owner and exact configuration revision required",
		);
	if (configuration.revision !== input.expectedRevision)
		throw createError(
			ErrorCodes.CONFLICT,
			"Owner and exact configuration revision required",
		);
	const row = await requireSavedPlanRow(
		db,
		{
			organizationId: configuration.organizationId,
			configurationId: input.id,
		},
		input.planId,
		"Compensation preview not found",
	);
	const plan = JSON.parse(row.plan) as Plan;
	const adapters = await resolveCalendarRoutes(context, configuration, true);
	if (plan.purpose !== "compensate")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Compensation requires its reviewed immutable preview",
		);
	await disableCalendarMonitoring(context, configuration);
	const lease = await createCalendarApplyStore(context, configuration, plan);
	const receipt = await executeLeasedPlan(lease, plan, (store) =>
		applyCompensation(configuration, plan, adapters, store),
	);
	const reset = await ledger.disableCalendarCoordinator(
		db,
		{
			organizationId: configuration.organizationId,
			configurationId: configuration.id,
		},
		configuration.revision,
		JSON.stringify({
			...configuration,
			mode: "preview",
			actions: [],
			revision: configuration.revision + 1,
		}),
	);
	if (!reset)
		throw createError(
			ErrorCodes.CONFLICT,
			"Calendar configuration revision changed before it could be reset",
		);
	return receipt;
}

export async function recoverCalendarPlan({
	context,
	input,
}: PlanHandlerArgs<"recover">) {
	const {
		loadCalendarConfig,
		resolveCalendarRoutes,
		createCalendarApplyStore,
	} = await import("../../services/calendar-coordinator/state");
	const { recoverPlan } =
		await import("../../services/calendar-coordinator/apply");
	const { configuration, db } = await loadCalendarConfig(
		context,
		requireOrgId(context),
		input.id,
	);
	if (configuration.revision !== input.expectedRevision)
		throw createError(
			ErrorCodes.CONFLICT,
			"Calendar configuration revision changed",
		);
	const scope = {
		organizationId: configuration.organizationId,
		configurationId: input.id,
	};
	const row = await requireSavedPlanRow(
		db,
		scope,
		input.planId,
		"Recovery plan not found",
	);
	const plan = JSON.parse(row.plan) as Plan;
	const lease = await createCalendarApplyStore(context, configuration, plan);
	return executeLeasedPlan(lease, plan, async (store) =>
		recoverPlan(
			configuration,
			plan,
			await resolveCalendarRoutes(context, configuration, true),
			store,
		),
	);
}
