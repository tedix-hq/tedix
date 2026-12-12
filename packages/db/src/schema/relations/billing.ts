/**
 * Drizzle Relations v2: billing domain.
 *
 * Imported directly by the composition root; do not add a barrel.
 */

import type { D1RelationsBuilder } from "../relations";

export const billingRelations = (r: D1RelationsBuilder) => ({
	// BILLING
	// =========================================================================

	billingPlanVersions: {
		accounts: r.many.billingAccounts({
			from: r.billingPlanVersions.id,
			to: r.billingAccounts.planVersionId,
		}),
		usagePeriods: r.many.billingUsagePeriods({
			from: r.billingPlanVersions.id,
			to: r.billingUsagePeriods.planVersionId,
		}),
		usageReservations: r.many.billingUsageReservations({
			from: r.billingPlanVersions.id,
			to: r.billingUsageReservations.planVersionId,
		}),
		serviceCreditReservations: r.many.billingServiceCreditReservations({
			from: r.billingPlanVersions.id,
			to: r.billingServiceCreditReservations.planVersionId,
		}),
	},

	// One row per organization: organizationId is the primary key.
	billingAccounts: {
		organization: r.one.organizations({
			from: r.billingAccounts.organizationId,
			to: r.organizations.id,
		}),
		planVersion: r.one.billingPlanVersions({
			from: r.billingAccounts.planVersionId,
			to: r.billingPlanVersions.id,
		}),
	},

	billingServiceRateCards: {
		reservations: r.many.billingServiceCreditReservations({
			from: r.billingServiceRateCards.id,
			to: r.billingServiceCreditReservations.rateCardId,
		}),
	},

	billingServiceCreditControls: {
		organization: r.one.organizations({
			from: r.billingServiceCreditControls.organizationId,
			to: r.organizations.id,
		}),
	},

	billingServiceCreditReservations: {
		organization: r.one.organizations({
			from: r.billingServiceCreditReservations.organizationId,
			to: r.organizations.id,
		}),
		planVersion: r.one.billingPlanVersions({
			from: r.billingServiceCreditReservations.planVersionId,
			to: r.billingPlanVersions.id,
		}),
		rateCard: r.one.billingServiceRateCards({
			from: r.billingServiceCreditReservations.rateCardId,
			to: r.billingServiceRateCards.id,
		}),
		tedi: r.one.tedis({
			from: [
				r.billingServiceCreditReservations.organizationId,
				r.billingServiceCreditReservations.tediId,
			],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
	},

	billingUsageReservations: {
		organization: r.one.organizations({
			from: r.billingUsageReservations.organizationId,
			to: r.organizations.id,
		}),
		planVersion: r.one.billingPlanVersions({
			from: r.billingUsageReservations.planVersionId,
			to: r.billingPlanVersions.id,
		}),
		tedi: r.one.tedis({
			from: [
				r.billingUsageReservations.organizationId,
				r.billingUsageReservations.tediId,
			],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		charges: r.many.billingUsageCharges({
			alias: "reservationCharge",
		}),
	},

	billingUsagePeriods: {
		organization: r.one.organizations({
			from: r.billingUsagePeriods.organizationId,
			to: r.organizations.id,
		}),
		planVersion: r.one.billingPlanVersions({
			from: r.billingUsagePeriods.planVersionId,
			to: r.billingPlanVersions.id,
		}),
		charges: r.many.billingUsageCharges({
			alias: "periodCharge",
		}),
	},

	billingUsageCharges: {
		organization: r.one.organizations({
			from: r.billingUsageCharges.organizationId,
			to: r.organizations.id,
		}),
		tedi: r.one.tedis({
			from: [
				r.billingUsageCharges.organizationId,
				r.billingUsageCharges.tediId,
			],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		reservation: r.one.billingUsageReservations({
			from: [
				r.billingUsageCharges.organizationId,
				r.billingUsageCharges.reservationId,
			],
			to: [
				r.billingUsageReservations.organizationId,
				r.billingUsageReservations.id,
			],
			alias: "reservationCharge",
		}),
		usagePeriod: r.one.billingUsagePeriods({
			from: [
				r.billingUsageCharges.organizationId,
				r.billingUsageCharges.usagePeriodId,
			],
			to: [r.billingUsagePeriods.organizationId, r.billingUsagePeriods.id],
			alias: "periodCharge",
		}),
	},
});
