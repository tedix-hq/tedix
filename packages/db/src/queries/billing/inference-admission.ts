/**
 * The reads spend admission needs, in one D1 round-trip.
 *
 * Admission runs before EVERY provider request — several times per embedded
 * turn — and it used to issue five serial reads: the entitlement, then inside
 * the policy resolver a second read of the same
 * `billingAccounts`/`billingPlanVersions` rows, the organization policy, a tedi
 * ownership check, and the tedi policy. No individual query was slow; the cost
 * was purely that they waited for each other, one D1 round-trip each, which is
 * why it never tracked payload size.
 *
 * `db.batch()` is D1's transaction primitive — `db.transaction()` is refused
 * with error 7500 — so one batch is both the fix and the supported idiom.
 *
 * Two consequences of batching, both deliberate:
 *
 * - The entitlement read already proves the billing account exists, so the
 *   policy resolver's own account read is redundant here. It is gone rather
 *   than batched.
 * - Reads that the serial version would have skipped now always run: an
 *   organization with no billing account still reads its policy row, and a tedi
 *   that fails the ownership check still reads its policy row. Those are the
 *   denial branches, they are rare, and the caller's CHECK order is unchanged —
 *   a denial is still a denial with the same code. Only wasted reads, never a
 *   different answer.
 *
 * Managed admission also batches the plan read its credit estimate needs.
 * Both plan joins select uniquely named outputs for D1's object-row results.
 */

import type { DbClient } from "../../client";
import {
	type RuntimeEntitlementResult,
	runtimeEntitlementFromRow,
	runtimeEntitlementQuery,
} from "../runtime-entitlements";
import {
	type EffectiveInferencePolicies,
	inferencePolicyQuery,
	organizationInferencePolicy,
	tediInferencePolicy,
	tediOwnershipQuery,
} from "./inference-policies";

import { billingPlanStatement } from "./reservations";

export interface InferenceAdmissionReads {
	/** Present only when requested: the plan a managed hold is priced from. */
	billingPlan?: { id: string; creditFx: unknown };
	entitlement: RuntimeEntitlementResult | null;
	/**
	 * Null exactly when the entitlement is null, matching what the serial
	 * resolver returned when its own account read found nothing.
	 */
	policies: EffectiveInferencePolicies | null;
}

export async function getInferenceAdmissionReads(
	db: DbClient,
	organizationId: string,
	tediId?: string | null,
	options: { billingPlan?: boolean } = {},
): Promise<InferenceAdmissionReads> {
	const entitlementStatement = runtimeEntitlementQuery(db, organizationId);
	const organizationStatement = inferencePolicyQuery(
		db,
		organizationId,
		"organization",
		"organization",
	);
	// A null tediId means "organization scope only". Batching the tedi reads
	// anyway would send a statement whose parameter does not exist.
	const planStatements = options.billingPlan
		? ([billingPlanStatement(db, organizationId)] as const)
		: ([] as const);
	const [entitlementRows, organizationRows, tediRows, tediPolicyRows, plans] =
		tediId == null
			? await db
					.batch([
						entitlementStatement,
						organizationStatement,
						...planStatements,
					])
					.then(
						([entitlement, organization, plans]) =>
							[entitlement, organization, [], [], plans] as const,
					)
			: await db.batch([
					entitlementStatement,
					organizationStatement,
					tediOwnershipQuery(db, organizationId, tediId),
					inferencePolicyQuery(db, organizationId, "tedi", tediId),
					...planStatements,
				]);
	const plan = options.billingPlan ? { billingPlan: plans?.[0] } : {};

	const entitlement = runtimeEntitlementFromRow(entitlementRows[0]);
	if (!entitlement) return { entitlement: null, policies: null, ...plan };

	const organization = organizationInferencePolicy(organizationRows[0]);
	if (tediId == null)
		return {
			entitlement,
			policies: { organization, tediFound: true },
			...plan,
		};
	if (!tediRows[0])
		return {
			entitlement,
			policies: { organization, tediFound: false },
			...plan,
		};
	return {
		...plan,
		entitlement,
		policies: {
			organization,
			tedi: tediInferencePolicy(tediPolicyRows[0]),
			tediFound: true,
		},
	};
}
