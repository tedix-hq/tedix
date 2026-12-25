import { CREDIT_BUDGET_CURRENCY } from "@tedix/db/schema/work-budget";
import { walletRpc } from "../../../lib/wallet-rpc";
import {
	createWorkResourcePool,
	getWorkResourcePoolByKey,
	listWorkResourcePools,
	listActiveWorkResourceHolders,
	updateWorkResourcePool,
} from "@tedix/db/queries/work-items/resources";
import {
	createWorkBudgetEnvelope,
	getWorkBudgetEnvelopeByScope,
	listWorkBudgetEnvelopes,
	updateWorkBudgetEnvelope,
} from "@tedix/db/queries/work-items/budgets";
import {
	WorkBudgetEnvelopeProjectionSchema,
	WorkBudgetEnvelopeSchema,
	WorkResourcePoolProjectionSchema,
	WorkResourcePoolSchema,
} from "@tedix/api-contract/schemas/work-readiness";
import { BILLING_FIGURES_PATH } from "@tedix/api-contract/utils/billing-figure-tools";
import { createError, ErrorCodes } from "../../orpc";
import { callerReceivesBillingFigures } from "../../orpc-authorization";
import { requireOwnerAdminWorkItemAuthor } from "./access-guards";
import { factoryOs } from "./work-authorization";
import { rethrowAdmissionError } from "./work-item-errors";

function resourcePoolOutput(row: {
	id: string;
	orgId: string;
	resourceKey: string;
	allocationMode: "exclusive" | "capacity";
	capacity: number;
	ownerRef: string | null;
	createdAt: string;
	updatedAt: string | null;
	version: number;
}) {
	return WorkResourcePoolSchema.parse(row);
}

function budgetEnvelopeOutput(row: {
	id: string;
	orgId: string;
	scopeType: "organization" | "project" | "case" | "work_item" | "objective";
	scopeId: string;
	currency: string;
	mode: "stop" | "alert";
	alertedPercent: number;
	limitMicros: number;
	reservationMicros: number;
	enabled: boolean;
	createdAt: string;
	updatedAt: string | null;
	version: number;
}) {
	return WorkBudgetEnvelopeSchema.parse(row);
}

export const putResourcePoolProcedure = factoryOs.putResourcePool.handler(
	async ({ input, context }) => {
		const orgId = context.organizationId;
		if (!orgId)
			throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
		await requireOwnerAdminWorkItemAuthor(
			context,
			orgId,
			"Work resource pool configuration",
		);
		const now = new Date().toISOString();
		try {
			const current = await getWorkResourcePoolByKey(context.db, {
				orgId,
				resourceKey: input.resourceKey,
				includeDisabled: true,
			});
			if (current) {
				if (input.expectedVersion === undefined) {
					throw createError(
						ErrorCodes.CONFLICT,
						"expectedVersion is required to update an existing resource pool",
					);
				}
				return resourcePoolOutput(
					await updateWorkResourcePool(context.db, {
						orgId,
						poolId: current.id,
						expectedVersion: input.expectedVersion,
						allocationMode: input.allocationMode,
						capacity: input.capacity,
						ownerRef: input.ownerRef,
						now,
					}),
				);
			}
			if (input.expectedVersion !== undefined) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Cannot CAS-update a resource pool that does not exist",
				);
			}
			return resourcePoolOutput(
				await createWorkResourcePool(context.db, {
					id: crypto.randomUUID(),
					orgId,
					resourceKey: input.resourceKey,
					allocationMode: input.allocationMode,
					capacity: input.capacity,
					ownerRef: input.ownerRef,
					now,
				}),
			);
		} catch (error) {
			rethrowAdmissionError(error);
		}
	},
);

export const putBudgetEnvelopeProcedure = factoryOs.putBudgetEnvelope.handler(
	async ({ input, context }) => {
		const orgId = context.organizationId;
		if (!orgId)
			throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
		await requireOwnerAdminWorkItemAuthor(
			context,
			orgId,
			"Work budget envelope configuration",
		);
		if (input.scopeType === "objective" && input.currency !== "credits")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"An objective budget is a credit budget: set currency to credits",
			);
		const now = new Date().toISOString();
		try {
			const current = await getWorkBudgetEnvelopeByScope(context.db, {
				orgId,
				scopeType: input.scopeType,
				scopeId: input.scopeId,
				includeDisabled: true,
			});
			if (current) {
				if (input.expectedVersion === undefined) {
					throw createError(
						ErrorCodes.CONFLICT,
						"expectedVersion is required to update an existing budget envelope",
					);
				}
				if (input.currency && input.currency !== current.currency)
					throw createError(
						ErrorCodes.CONFLICT,
						"A budget envelope keeps its currency; disable it and create a new one",
					);
				return budgetEnvelopeOutput(
					await updateWorkBudgetEnvelope(context.db, {
						orgId,
						envelopeId: current.id,
						expectedVersion: input.expectedVersion,
						limitMicros: input.limitMicros,
						reservationMicros: input.reservationMicros,
						mode:
							input.scopeType === "work_item" && current.currency === "USD"
								? "alert"
								: input.mode,
						enabled: input.enabled,
						now,
					}),
				);
			}
			if (input.enabled === false)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"There is no budget to turn off at this scope",
				);
			if (input.expectedVersion !== undefined) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Cannot CAS-update a budget envelope that does not exist",
				);
			}
			return budgetEnvelopeOutput(
				await createWorkBudgetEnvelope(context.db, {
					id: crypto.randomUUID(),
					orgId,
					scopeType: input.scopeType,
					scopeId: input.scopeId,
					limitMicros: input.limitMicros,
					reservationMicros:
						input.currency === "credits" ? 0 : input.reservationMicros,
					currency: input.currency ?? "USD",
					mode:
						input.scopeType === "work_item" && input.currency !== "credits"
							? "alert"
							: input.mode,
					now,
				}),
			);
		} catch (error) {
			rethrowAdmissionError(error);
		}
	},
);

export const listResourcePoolsProcedure = factoryOs.listResourcePools.handler(
	async ({ input, context }) => {
		const orgId = context.organizationId;
		if (!orgId)
			throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
		const observedAt = new Date().toISOString();
		const limit = input?.limit ?? 50;
		const page = await listWorkResourcePools(context.db, {
			orgId,
			at: observedAt,
			resourceKey: input?.resourceKey,
			saturatedOnly: input?.saturatedOnly,
			cursor: input?.cursor,
			limit,
		});
		const holders = await listActiveWorkResourceHolders(context.db, {
			orgId,
			poolIds: page.data.map((row) => row.pool.id),
			at: observedAt,
		});
		return {
			data: page.data.map((row) =>
				WorkResourcePoolProjectionSchema.parse({
					pool: resourcePoolOutput(row.pool),
					activeReserved: row.activeReserved,
					effectiveAvailable: row.effectiveAvailable,
					holders: holders
						.filter((holder) => holder.poolId === row.pool.id)
						.slice(0, 8)
						.map(
							({
								poolId: _poolId,
								reservationId: _reservationId,
								holderRank: _rank,
								...holder
							}) => holder,
						),
					holdersTruncated:
						holders.filter((holder) => holder.poolId === row.pool.id).length >
						8,
				}),
			),
			nextCursor: page.nextCursor,
			observedAt,
		};
	},
);

export const listBudgetEnvelopesProcedure =
	factoryOs.listBudgetEnvelopes.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		if (!orgId)
			throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
		if (!callerReceivesBillingFigures(context))
			throw createError(
				ErrorCodes.FORBIDDEN,
				`Budgets show billing figures. People with billing access see them on ${BILLING_FIGURES_PATH}.`,
			);
		const observedAt = new Date().toISOString();
		const limit = input?.limit ?? 50;
		const page = await listWorkBudgetEnvelopes(context.db, {
			orgId,
			at: observedAt,
			cursor: input?.cursor,
			limit,
			includeDisabled: input?.includeDisabled,
		});
		// A credit budget's spend lives in the organization wallet.
		const creditIds = page.data
			.filter((row) => row.currency === CREDIT_BUDGET_CURRENCY)
			.map((row) => row.id);
		const walletSpend = creditIds.length
			? ((await walletRpc(context.env).wallet(orgId, "budget-spend", {
					budgetIds: creditIds,
				})) as Record<string, number>)
			: {};
		return {
			data: page.data.map((row) => {
				const committedMicros =
					row.currency === CREDIT_BUDGET_CURRENCY
						? (walletSpend[row.id] ?? 0)
						: row.committedMicros;
				const expectedMicros =
					row.reservationMicros > 0 ? row.reservationMicros : null;
				const actualMicros = row.actualCostMicros;
				return WorkBudgetEnvelopeProjectionSchema.parse({
					envelope: budgetEnvelopeOutput(row),
					...(row.scopeType === "work_item" &&
					row.mode === "alert" &&
					row.currency === "USD"
						? {
								workCost: {
									expectedMicros,
									actualMicros,
									variance:
										expectedMicros !== null && actualMicros !== null
											? actualMicros / expectedMicros
											: null,
								},
							}
						: {}),
					committedMicros,
					availableMicros: Math.max(0, row.limitMicros - committedMicros),
				});
			}),
			nextCursor: page.nextCursor,
			observedAt,
		};
	});
