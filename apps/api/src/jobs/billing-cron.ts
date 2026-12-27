/// <reference path="../../worker-configuration.d.ts" />
/**
 * Every-15-minute billing maintenance + AI Gateway cost ingestion tick,
 * owned by this module.
 */

import type { DbClient } from "@tedix/db/client";
import { walletRpc } from "../lib/wallet-rpc";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

async function measurePhase<T>(
	phase: string,
	operation: () => Promise<T>,
): Promise<T> {
	const started = performance.now();
	try {
		return await operation();
	} finally {
		console.log({
			component: "api.billing-cron",
			event: "billing_phase_duration",
			phase,
			durationMs: Math.round(performance.now() - started),
		});
	}
}

/** The organization whose settled call costs are archived, if policy names one. */
async function callCostArchiveOrganization(
	env: CloudflareEnv,
	db: DbClient,
): Promise<string | undefined> {
	if (!env.LOGS_DB || !env.TEDI_R2_BUCKET) return undefined;
	const archivePolicy = "settled-org-call-cost-archive";
	try {
		const { getActiveSystemPolicyDefinition } =
			await import("@tedix/db/queries/control-plane/system-policy");
		const definition = await getActiveSystemPolicyDefinition(db, archivePolicy);
		const organizationId = definition?.[archivePolicy];
		if (typeof organizationId === "string" && organizationId.trim())
			return organizationId;
	} catch (error) {
		console.warn({
			component: "api.billing-cron",
			event: "call_cost_archive_policy_failed",
			exception: safeExceptionTopology(error),
		});
	}
	return undefined;
}

/**
 * Every two minutes: charge ended calls from their provider log and return the
 * holds of failed and broken-off ones, so credits are not set aside for finished replies. The
 * quarter-hour tick still owns the log cursor and everything it feeds.
 */
export async function settleEndedCalls(
	env: CloudflareEnv,
): Promise<Record<string, number>> {
	const { resolveBillingSettlementMode } =
		await import("../lib/billing-settlement-mode");
	if (resolveBillingSettlementMode(env) !== "managed") return {};
	const [
		{ coreDb },
		{ ingestGatewayLogCosts },
		{ releaseUnchargedHolds, settleUnbilledGatewayCosts },
	] = await Promise.all([
		import("@tedix/db/core-store/scope"),
		import("./gateway-cost-ingestion"),
		import("./gateway-cost-settlement"),
	]);
	const db = coreDb(env);
	const results = await ingestGatewayLogCosts(db, env, { recentOnly: true });
	const wallet = walletRpc(env);
	const holdsReleased = await releaseUnchargedHolds(
		wallet,
		results.flatMap((result) => result.unchargedHolds),
	);
	const settlement = await settleUnbilledGatewayCosts(
		db,
		wallet,
		await callCostArchiveOrganization(env, db),
	);
	const failure = results.find((result) => result.failure)?.failure;
	if (failure) throw new Error(`Recent gateway log read failed: ${failure}`);
	return {
		gatewayRowsIngested: results.reduce((sum, row) => sum + row.ingested, 0),
		callsSettled: settlement.settled,
		callsFailed: settlement.failed,
		holdsReleased,
	};
}

export async function runBillingAndGatewayCostTick(
	env: CloudflareEnv,
): Promise<Record<string, number>> {
	const { resolveBillingSettlementMode } =
		await import("../lib/billing-settlement-mode");
	const settlementMode = resolveBillingSettlementMode(env);
	try {
		const { coreDb } = await import("@tedix/db/core-store/scope");
		const db = coreDb(env);
		const billingNow = new Date().toISOString();
		const affected = {
			internalPlansEnded: 0,
			periodsRenewed: 0,
			trialsSuspended: 0,
			reservationsExpired: 0,
		};
		if (settlementMode === "managed") {
			// Top-up credits need no expiry job: the pool reads only unexpired
			// top-ups, and included credits end with their period.
			const [
				{ expireBillingReservations },
				{ rollBillingPeriods },
				{ endDueInternalPlans },
			] = await Promise.all([
				import("@tedix/db/queries/billing/reservations"),
				import("@tedix/db/queries/billing/billing-periods"),
				import("@tedix/db/queries/billing/internal-plan"),
			]);
			// Before the rollover, which suspends a trial that comes back ended.
			const internalPlans = await measurePhase("internal_plan_end", () =>
				endDueInternalPlans(db, billingNow),
			);
			for (const { organizationId, error } of internalPlans.failures)
				console.warn({
					component: "api.billing-cron",
					event: "internal_plan_end_failed",
					organizationId,
					exception: safeExceptionTopology(error),
				});
			const periods = await measurePhase("period_rollover", () =>
				rollBillingPeriods(db, billingNow),
			);
			const expiredReservations = await measurePhase("reservation_expiry", () =>
				expireBillingReservations(db, billingNow),
			);
			if (
				periods.renewed > 0 ||
				periods.suspendedTrials > 0 ||
				expiredReservations > 0
			) {
				console.log(
					`[Scheduled] Billing maintenance: renewed=${periods.renewed} suspendedTrials=${periods.suspendedTrials} expiredReservations=${expiredReservations}`,
				);
			}
			Object.assign(affected, {
				internalPlansEnded: internalPlans.ended,
				periodsRenewed: periods.renewed,
				trialsSuspended: periods.suspendedTrials,
				reservationsExpired: expiredReservations,
			});
		}

		const { ingestGatewayLogCosts } = await import("./gateway-cost-ingestion");
		const results = await measurePhase("gateway_ingestion", () =>
			ingestGatewayLogCosts(db, env),
		);
		// After gateway ingestion: the meter subtracts calls the gateway recorded.
		try {
			const { runBedrockUsageMeter } = await import("./bedrock-usage-meter");
			const meter = await measurePhase("bedrock_usage_meter", () =>
				runBedrockUsageMeter(db, env),
			);
			if (meter.status !== "not_configured")
				console.log({
					component: "api.billing-cron",
					event: "bedrock_usage_meter",
					...meter,
				});
			const now = new Date();
			// Once a day; Cost Explorer has usually settled the previous day by then.
			if (
				meter.status === "metered" &&
				now.getUTCHours() === 6 &&
				now.getUTCMinutes() < 15
			) {
				const { reconcileBedrockDailyCost } =
					await import("./bedrock-cost-reconciliation");
				const reconciliation = await measurePhase(
					"bedrock_cost_reconciliation",
					() => reconcileBedrockDailyCost(db, env, { now }),
				);
				console.log({
					component: "api.billing-cron",
					event: "bedrock_cost_reconciliation",
					...reconciliation,
				});
			}
		} catch (error) {
			console.warn({
				component: "api.billing-cron",
				event: "bedrock_usage_meter_failed",
				exception: safeExceptionTopology(error),
			});
		}
		try {
			const { deliverProviderSpendNotices } =
				await import("./provider-spend-notices");
			await measurePhase("provider_spend_notices", () =>
				deliverProviderSpendNotices(db),
			);
		} catch (error) {
			console.warn({
				component: "api.billing-cron",
				event: "provider_spend_notices_failed",
				exception: safeExceptionTopology(error),
			});
		}
		if (settlementMode === "managed") {
			const { resolveStripeEnvironment, getStripeEnvironmentConfig } =
				await import("../lib/stripe-environment");
			const { releaseUnchargedHolds, settleUnbilledGatewayCosts } =
				await import("./gateway-cost-settlement");
			const stripeEnvironment = resolveStripeEnvironment(env);
			const stripeConfig = getStripeEnvironmentConfig(env, stripeEnvironment);
			const archiveBucket = env.TEDI_R2_BUCKET;
			const logs = env.LOGS_DB;
			const archiveOrg = await callCostArchiveOrganization(env, db);
			const wallet = walletRpc(env);
			await releaseUnchargedHolds(
				wallet,
				results.flatMap((result) => result.unchargedHolds),
			);
			const settlement = await measurePhase("gateway_settlement", () =>
				settleUnbilledGatewayCosts(db, wallet, archiveOrg),
			);
			if (
				settlement.failed > 0 ||
				settlement.quarantined > 0 ||
				settlement.remainingAtLeast > 0
			) {
				console.warn(
					JSON.stringify({
						signal: "billing.settlement.summary",
						settled: settlement.settled,
						failed: settlement.failed,
						quarantined: settlement.quarantined,
						providerUsageRecorded: settlement.providerUsageRecorded,
						remainingAtLeast: settlement.remainingAtLeast,
						errorSummaries: settlement.errorSummaries,
					}),
				);
			}
			const { settleMeterAllowances } = await import("./meter-settlement");
			const meterSettlement = await measurePhase("meter_allowances", () =>
				settleMeterAllowances(db, billingNow),
			);
			if (meterSettlement.chargedCredits > 0) {
				console.log(
					`[Scheduled] Meter settlement: orgs=${meterSettlement.organizations} charged=${meterSettlement.chargedCredits}`,
				);
			}
			const { drainStripeMeterOutbox } = await import("./stripe-meter-outbox");
			const stripe = await measurePhase("meter_outbox", () =>
				drainStripeMeterOutbox(
					db,
					stripeConfig.secretKey,
					stripeEnvironment,
					env,
				),
			);
			if (stripe.failed > 0) {
				console.warn(
					`[gateway-cost-ingestion] Stripe outbox claimed=${stripe.claimed} sent=${stripe.sent} failed=${stripe.failed}`,
				);
			}
			if (archiveOrg && logs && archiveBucket) {
				try {
					const { createDbQueryClient } =
						await import("@tedix/db/query-client");
					const { archiveSettledOrgCallCosts } =
						await import("../services/d1-retention-archive-chunks");
					const organizationId = archiveOrg;
					Object.assign(
						affected,
						await measurePhase("settled_call_cost_archive", () =>
							archiveSettledOrgCallCosts(
								db,
								createDbQueryClient(logs),
								archiveBucket,
								organizationId,
							),
						),
					);
				} catch (error) {
					console.warn({
						component: "api.billing-cron",
						event: "settled_call_cost_archive_failed",
						exception: safeExceptionTopology(error),
					});
					Object.assign(affected, { settledCallCostArchiveFailed: 1 });
				}
			}
		}
		if (settlementMode === "managed") {
			try {
				// Settlement raises the 80%/100% notices; tell admins in the same tick.
				const { deliverCreditNotices } =
					await import("./credit-notice-delivery");
				const notices = await measurePhase("credit_notices", () =>
					deliverCreditNotices(env, db),
				);
				if (notices.failed > 0) {
					console.warn(
						JSON.stringify({
							signal: "billing.credit_notice.summary",
							...notices,
						}),
					);
				}
			} catch (noticeError) {
				// Notice delivery retries next tick; it must not fail billing.
				console.warn({
					component: "api.billing-cron",
					event: "credit_notice_delivery_failed",
					exception: safeExceptionTopology(noticeError),
				});
			}
		}
		try {
			const { reconcileCloudflareCredentialFinding } =
				await import("../lib/cloudflare-credential-health");
			await reconcileCloudflareCredentialFinding(db, env, results, billingNow);
		} catch (findingError) {
			// Alert persistence/egress is fail-soft: it must never hide the actual
			// ingestion result or turn a healthy provider probe into a failed tick.
			console.warn({
				component: "api.billing-cron",
				event: "billing_credential_health_reconciliation_failed",
				exception: safeExceptionTopology(findingError),
			});
		}
		// A failed gateway must not report as a quiet one. Before this, a
		// persistent AI Gateway auth failure logged `ingested=0 skipped=0` at
		// console.log level every 15 min — indistinguishable from "nothing new"
		// — while the cost ledger stayed empty for days.
		const failed = results.filter((r) => r.failure);
		if (failed.length > 0) {
			console.error({
				component: "api.billing-cron",
				event: "gateway_cost_ingestion_failed",
				failedGateways: failed.length,
				totalGateways: results.length,
			});
			throw new Error(
				`Gateway cost ingestion failed for ${failed.length}/${results.length} gateway(s)`,
			);
		} else {
			const summary = results
				.map(
					(r) => `${r.gatewayId}: ingested=${r.ingested} skipped=${r.skipped}`,
				)
				.join(", ");
			console.log(`[Scheduled] Gateway cost ingestion: ${summary}`);
		}
		try {
			const [{ getBillingReservationFreshness }, { getCostLedgerFreshness }] =
				await Promise.all([
					import("@tedix/db/queries/billing/reservation-reads"),
					import("@tedix/db/queries/tedi-usage-spend"),
				]);
			const [reservations, ledger] = await Promise.all([
				getBillingReservationFreshness(db, Date.parse(billingNow)),
				getCostLedgerFreshness(db, Date.parse(billingNow)),
			]);
			const { reconcileBillingMeteringFreshness } =
				await import("../lib/billing-metering-health");
			await reconcileBillingMeteringFreshness(
				db,
				env,
				{
					maxReservationAt: reservations.maxCreatedAt,
					maxGatewaySnapshotAt: ledger.maxSnapshotAt,
				},
				billingNow,
			);
		} catch (freshnessError) {
			console.warn({
				component: "api.billing-cron",
				event: "billing_metering_freshness_reconciliation_failed",
				exception: safeExceptionTopology(freshnessError),
			});
		}
		return {
			...affected,
			gatewayRowsSkipped: results.reduce(
				(sum, result) => sum + result.skipped,
				0,
			),
			gatewayContentions: results.filter((result) => result.contended).length,
			gatewayRowsIngested: results.reduce(
				(sum, result) => sum + result.ingested,
				0,
			),
		};
	} catch (err) {
		console.warn({
			component: "api.billing-cron",
			event: "billing_gateway_cost_tick_failed",
			exception: safeExceptionTopology(err),
		});
		throw err;
	}
}
