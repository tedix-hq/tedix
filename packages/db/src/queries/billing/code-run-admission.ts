/**
 * Code-run admission: admit and charge one tool run against the credit pool
 * before it executes.
 */

import { and, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { billingCreditConsumptions as schemaBillingCreditConsumptions } from "../../schema/billing-credits";
import { buildCreditConsumptionStatements } from "./credit-consumption";
import {
	type CreditRefusalCode,
	creditRefusalReason,
	getCreditPoolSnapshot,
} from "./credit-pool";

/** Has this consumption id been recorded? One read after the batch. */
async function creditConsumptionRecorded(
	db: DbClient,
	id: string,
): Promise<boolean> {
	const billingCreditConsumptions = coreTable(
		db,
		schemaBillingCreditConsumptions,
	);
	const rows = await db
		.select({ id: billingCreditConsumptions.id })
		.from(billingCreditConsumptions)
		.where(eq(billingCreditConsumptions.id, id))
		.limit(1);
	return rows.length > 0;
}

export interface CodeRunAdmissionInput {
	organizationId: string;
	/** Stable per execution; a retried execution is charged once. */
	executionId: string;
	tediId?: string | null;
	userId?: string | null;
	credits: number;
	now: string;
	stripeEnvironment?: "test" | "live";
}

export type CodeRunAdmissionDecision =
	| { allowed: true; replayed: boolean; credits: number }
	| { allowed: false; code: CreditRefusalCode };

/**
 * Admit and charge one tool run in a single D1 batch: the consumption row is
 * inserted only while the pool, tedi cap and member cap all have room.
 */
export async function admitCodeRun(
	db: DbClient,
	input: CodeRunAdmissionInput,
): Promise<CodeRunAdmissionDecision> {
	const billingCreditConsumptions = coreTable(
		db,
		schemaBillingCreditConsumptions,
	);
	const [existing] = await db
		.select({ credits: billingCreditConsumptions.credits })
		.from(billingCreditConsumptions)
		.where(
			and(
				eq(billingCreditConsumptions.kind, "code_run"),
				eq(billingCreditConsumptions.sourceRef, input.executionId),
				eq(billingCreditConsumptions.organizationId, input.organizationId),
			),
		)
		.limit(1);
	if (existing)
		return { allowed: true, replayed: true, credits: existing.credits };
	const subject = { tediId: input.tediId, userId: input.userId };
	const snapshot = await getCreditPoolSnapshot(db, {
		organizationId: input.organizationId,
		now: input.now,
		subject,
	});
	if (!snapshot) return { allowed: false, code: "billing_not_configured" };
	const id = crypto.randomUUID();
	await db.batch(
		buildCreditConsumptionStatements(db, {
			id,
			organizationId: input.organizationId,
			kind: "code_run",
			sourceRef: input.executionId,
			tediId: input.tediId,
			userId: input.userId,
			periodStart: snapshot.periodStart,
			periodEnd: snapshot.periodEnd,
			credits: input.credits,
			now: input.now,
			stripeEnvironment: input.stripeEnvironment,
			admit: true,
		}),
	);
	if (await creditConsumptionRecorded(db, id))
		return { allowed: true, replayed: false, credits: input.credits };
	const refreshed = await getCreditPoolSnapshot(db, {
		organizationId: input.organizationId,
		now: input.now,
		subject,
	});
	return {
		allowed: false,
		code:
			creditRefusalReason(refreshed, {
				now: input.now,
				credits: input.credits,
			}) ?? "monthly_credit_limit_reached",
	};
}
