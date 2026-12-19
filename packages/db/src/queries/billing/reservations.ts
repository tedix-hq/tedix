/**
 * AI admission against the organization credit pool.
 *
 * Before a provider call, the estimated provider cost (governed provider
 * rates, USD) is converted to EUR at the plan's pinned reference rate and
 * doubled: credits = ceil(cost in EUR x 2 / EUR 0.01). Those credits are held
 * on the reservation until settlement replaces them with the actual cost.
 */
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonParameter } from "../../core-store/dialect";
import {
	billingAccounts as schemaBillingAccounts,
	billingPlanVersions as schemaBillingPlanVersions,
} from "../../schema/billing";
import {
	type BillingUsageReservation,
	type BillingUsageSource,
	billingUsageReservations as schemaBillingUsageReservations,
} from "../../schema/billing-usage";
import { estimateAiCredits } from "./ai-credit-estimates";
import {
	type CreditPoolSnapshot,
	type CreditRefusalCode,
	buildCreditCapacitySelect,
	buildCreditPoolSelect,
	creditAdmissionPredicate,
	creditRefusalReason,
	getCreditPoolSnapshot,
} from "./credit-pool";

export type BillingReservationDecision =
	| {
			allowed: true;
			reservation: Pick<
				BillingUsageReservation,
				"id" | "planVersionId" | "expiresAt" | "credits"
			>;
	  }
	| {
			allowed: false;
			code: CreditRefusalCode | "pricing_unavailable";
			snapshot: CreditPoolSnapshot | null;
	  };

/** The organization's plan and its pinned credit rate, for pricing a hold. */
export function billingPlanStatement(db: DbClient, organizationId: string) {
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	const billingPlanVersions = coreTable(db, schemaBillingPlanVersions);
	return db
		.select({
			id: billingPlanVersions.id,
			creditFx: billingPlanVersions.creditFx,
		})
		.from(billingAccounts)
		.innerJoin(
			billingPlanVersions,
			eq(billingAccounts.planVersionId, billingPlanVersions.id),
		)
		.where(eq(billingAccounts.organizationId, organizationId))
		.limit(1);
}
/** Atomically checks the credit pool and reserves one provider inference. */
export async function reserveBillingUsage(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		tediId?: string | null;
		userId?: string | null;
		source: BillingUsageSource;
		provider: string;
		model: string;
		deploymentScope?: string;
		estimatedInputTokens: number;
		estimatedOutputTokens: number;
		runId?: string | null;
		traceId?: string | null;
		idempotencyKey: string;
		expiresAt: string;
		metadata?: Record<string, JsonValue>;
		now: string;
		/** Credits the caller already priced; otherwise priced here from the plan's rate. */
		credits?: number;
	},
): Promise<BillingReservationDecision> {
	const billingUsageReservations = coreTable(
		db,
		schemaBillingUsageReservations,
	);
	const estimatedTokens =
		input.estimatedInputTokens + input.estimatedOutputTokens;
	if (
		!Number.isSafeInteger(estimatedTokens) ||
		(estimatedTokens === 0 && input.credits === undefined) ||
		estimatedTokens < 0 ||
		input.estimatedInputTokens < 0 ||
		input.estimatedOutputTokens < 0
	)
		throw new Error(
			"Estimated billing tokens must be non-negative safe integers; zero requires explicit credits",
		);

	// Scoped by organization as well as key: an unscoped read could hand one
	// organization another's reservation and admit without reserving anything.
	const [existing, plans] = await db.batch([
		db
			.select()
			.from(billingUsageReservations)
			.where(
				and(
					eq(billingUsageReservations.idempotencyKey, input.idempotencyKey),
					eq(billingUsageReservations.organizationId, input.organizationId),
				),
			)
			.limit(1),
		billingPlanStatement(db, input.organizationId),
	]);
	const plan = plans[0];
	const subject = { tediId: input.tediId, userId: input.userId };
	const snapshot = () =>
		getCreditPoolSnapshot(db, {
			organizationId: input.organizationId,
			now: input.now,
			subject,
		});
	if (existing[0]) {
		return (existing[0].status === "reserved" &&
			existing[0].expiresAt > input.now) ||
			existing[0].status === "settled"
			? { allowed: true, reservation: existing[0] }
			: {
					allowed: false,
					code: "monthly_credit_limit_reached",
					snapshot: await snapshot(),
				};
	}
	if (!plan && input.credits === undefined)
		return { allowed: false, code: "billing_not_configured", snapshot: null };

	const credits =
		input.credits ??
		(await estimateAiCredits(db, {
			creditFx: plan?.creditFx ?? null,
			provider: input.provider,
			model: input.model,
			deploymentScope: input.deploymentScope,
			estimatedInputTokens: input.estimatedInputTokens,
			estimatedOutputTokens: input.estimatedOutputTokens,
			now: input.now,
		}));
	if (credits === null || !Number.isSafeInteger(credits) || credits < 0)
		return {
			allowed: false,
			code: "pricing_unavailable",
			snapshot: await snapshot(),
		};

	const poolQuery = buildCreditPoolSelect(db, {
		organizationId: input.organizationId,
		now: input.now,
		subject,
	});
	const pool = db.$with("pool").as(poolQuery);
	const capacityQuery = buildCreditCapacitySelect(db, pool, {
		now: input.now,
		subject,
	});
	const capacity = db.$with("capacity").as(capacityQuery);
	// Raw: the eligibility CTE is AS MATERIALIZED, which Drizzle $with cannot
	// emit; the pool and capacity CTEs are the shared credit-admission builders.
	const reservationStatement = db.all(sql`
		WITH pool AS ${poolQuery},
		capacity AS ${capacityQuery}
		INSERT INTO ${billingUsageReservations} (
			id, organization_id, plan_version_id, tedi_id, user_id, status, source,
			provider, model, estimated_input_tokens, estimated_output_tokens,
			estimated_charge_micros, credits, period_start, period_end, run_id,
			trace_id, idempotency_key, rejection_code, expires_at, metadata,
			created_at, updated_at
		)
		SELECT
			${input.id}, capacity.organization_id, capacity.plan_version_id,
			${input.tediId ?? null}, ${input.userId ?? null}, 'reserved',
			${input.source}, ${input.provider}, ${input.model},
			${input.estimatedInputTokens}, ${input.estimatedOutputTokens},
			0, ${credits}, capacity.period_start, capacity.period_end,
			${input.runId ?? null}, ${input.traceId ?? null},
			${input.idempotencyKey}, NULL, ${input.expiresAt},
			${jsonParameter(db, input.metadata ?? {})}, ${input.now}, ${input.now}
		FROM capacity
		WHERE capacity.plan_version_id = ${plan?.id ?? null}
			AND ${input.expiresAt} > ${input.now}
			AND ${creditAdmissionPredicate(capacity, { now: input.now, credits })}
		ON CONFLICT(idempotency_key) DO NOTHING
		RETURNING
			id,
			plan_version_id AS "planVersionId",
			expires_at AS "expiresAt",
			credits
	`);
	const inserted = (await reservationStatement) as Array<
		Pick<
			BillingUsageReservation,
			"id" | "planVersionId" | "expiresAt" | "credits"
		>
	>;
	if (inserted[0]) return { allowed: true, reservation: inserted[0] };

	const current = await snapshot();
	return {
		allowed: false,
		code:
			creditRefusalReason(current, { now: input.now, credits }) ??
			unclassifiedRefusal(input.organizationId, credits),
		snapshot: current,
	};
}

/**
 * The INSERT refused but the pool snapshot admits the credits: a race with
 * another reservation or an expired hold. Name the pool limit and record the
 * shape so drift between the two copies stays visible.
 */
function unclassifiedRefusal(
	organizationId: string,
	credits: number,
): CreditRefusalCode {
	try {
		console.log(
			JSON.stringify({
				_tr: "admission_refusal_unclassified",
				organizationId,
				credits,
			}),
		);
	} catch {
		/* a diagnostic must never fail an admission decision */
	}
	return "monthly_credit_limit_reached";
}

export async function releaseBillingReservation(
	db: DbClient,
	input: {
		reservationId: string;
		organizationId: string;
		reason: string;
		now: string;
	},
): Promise<BillingUsageReservation | null> {
	const billingUsageReservations = coreTable(
		db,
		schemaBillingUsageReservations,
	);
	const [row] = await db
		.update(billingUsageReservations)
		.set({
			status: "released",
			rejectionCode: input.reason,
			releasedAt: input.now,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingUsageReservations.id, input.reservationId),
				eq(billingUsageReservations.organizationId, input.organizationId),
				eq(billingUsageReservations.status, "reserved"),
			),
		)
		.returning();
	return row ?? null;
}

export async function expireBillingReservations(
	db: DbClient,
	now: string,
): Promise<number> {
	const billingUsageReservations = coreTable(
		db,
		schemaBillingUsageReservations,
	);
	const rows = await db
		.update(billingUsageReservations)
		.set({ status: "expired", updatedAt: now })
		.where(
			// bound-params: a subquery, not a bound list.
			inArray(
				billingUsageReservations.id,
				db
					.select({ id: billingUsageReservations.id })
					.from(billingUsageReservations)
					.where(
						and(
							eq(billingUsageReservations.status, "reserved"),
							lte(billingUsageReservations.expiresAt, now),
						),
					)
					.orderBy(asc(billingUsageReservations.expiresAt))
					.limit(500),
			),
		)
		.returning({ id: billingUsageReservations.id });
	return rows.length;
}
