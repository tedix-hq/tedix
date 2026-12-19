import type { StripeEnvironment } from "@tedix/api-contract/schemas/billing";
import type { DbClient } from "@tedix/db/client";
import {
	claimStripeMeterOutbox,
	markStripeMeterOutboxFailed,
	markStripeMeterOutboxSent,
	STRIPE_METER_OUTBOX_MAX_ATTEMPTS,
} from "@tedix/db/queries/billing/meter-outbox";

import { getStripe } from "../lib/stripe";

const STRIPE_OUTBOX_BATCH_SIZE = 100;
const STRIPE_LEASE_MS = 5 * 60 * 1_000;

export interface StripeOutboxDrainResult {
	claimed: number;
	sent: number;
	failed: number;
}

interface StripeOutboxAlertEnv {
	EMAIL?: SendEmail;
	HEALTH_ALERT_EMAIL?: string;
	HEALTH_ALERT_WEBHOOK?: string;
}

function retryAt(attemptCount: number, nowMs: number): string {
	const delayMs = Math.min(
		24 * 60 * 60 * 1_000,
		30_000 * 2 ** Math.min(attemptCount, 10),
	);
	return new Date(nowMs + delayMs).toISOString();
}

export async function drainStripeMeterOutbox(
	db: DbClient,
	stripeSecretKey: string | undefined,
	stripeEnvironment: StripeEnvironment = "live",
	alertEnv?: StripeOutboxAlertEnv,
): Promise<StripeOutboxDrainResult> {
	if (!stripeSecretKey?.trim()) return { claimed: 0, sent: 0, failed: 0 };
	const nowMs = Date.now();
	const now = new Date(nowMs).toISOString();
	const rows = await claimStripeMeterOutbox(db, {
		stripeEnvironment,
		now,
		leaseExpiresAt: new Date(nowMs + STRIPE_LEASE_MS).toISOString(),
		limit: STRIPE_OUTBOX_BATCH_SIZE,
	});
	const stripe = await getStripe(stripeSecretKey);
	let sent = 0;
	let failed = 0;
	for (const row of rows) {
		try {
			const event = await stripe.billing.meterEvents.create(
				{
					event_name: row.eventName,
					identifier: row.idempotencyKey,
					payload: {
						stripe_customer_id: row.stripeCustomerId,
						value: String(row.quantity),
					},
				},
				{ idempotencyKey: row.idempotencyKey },
			);
			await markStripeMeterOutboxSent(db, {
				id: row.id,
				stripeEventId: event.identifier,
				now: new Date().toISOString(),
			});
			sent++;
		} catch (error) {
			failed++;
			const message = error instanceof Error ? error.message : String(error);
			await markStripeMeterOutboxFailed(db, {
				id: row.id,
				error: message,
				nextAttemptAt: retryAt(row.attemptCount + 1, nowMs),
				now: new Date().toISOString(),
			});
			if (row.attemptCount + 1 >= STRIPE_METER_OUTBOX_MAX_ATTEMPTS) {
				console.error(
					`[billing-metering] Stripe meter outbox row DEAD-LETTERED after ${row.attemptCount + 1} attempts — operator intervention required id=${row.id} identifier=${row.idempotencyKey}:`,
					message,
				);
				if (alertEnv) {
					const { sendOpsAlert } = await import("../lib/ops-alert-egress");
					await sendOpsAlert(alertEnv, {
						subject: "[Tedix Health] P1 · Stripe meter export dead-lettered",
						text:
							`Stripe meter outbox row ${row.id} reached ${row.attemptCount + 1} attempts in ${stripeEnvironment} mode and requires operator intervention. ` +
							"Tedix usage remains durable in D1, but Stripe aggregation is no longer advancing for this row.",
						emailRecipients: alertEnv.HEALTH_ALERT_EMAIL,
						webhookUrl: alertEnv.HEALTH_ALERT_WEBHOOK,
						meta: {
							signal: "billing.stripe_meter_outbox.dead",
							outboxId: row.id,
							attempts: row.attemptCount + 1,
							stripeEnvironment,
						},
					});
				}
			} else {
				console.error(
					`[billing-metering] Stripe meter outbox failed id=${row.id} attempt=${row.attemptCount + 1}:`,
					message,
				);
			}
		}
	}
	return { claimed: rows.length, sent, failed };
}
