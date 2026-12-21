/**
 * Stripe Webhook Handler
 * Processes Stripe subscription lifecycle events
 *
 * Security: Stripe signature verification (required)
 * Events handled:
 * - checkout.session.completed: Link Stripe customer, activate subscription
 * - customer.subscription.updated: Tier changes, status changes
 * - customer.subscription.deleted: Subscription cancelled
 * - invoice.payment_failed: Mark subscription as suspended
 */

import type { StripeEnvironment } from "@tedix/api-contract/schemas/billing";
import {
	markStripeWebhookEventFailed,
	markStripeWebhookEventProcessed,
} from "@tedix/db/queries/billing/stripe-webhook-lease";
import {
	claimStripeWebhookEvent,
	hasNewerProcessedStripeWebhookEvent,
	type StripeBillingWebhookOutcome,
} from "@tedix/db/queries/billing/stripe-webhooks";
import type { Context } from "hono";
import type Stripe from "stripe";
import {
	assertFleetAuthorityAvailable,
	FleetAuthorityUnavailableError,
	resolveFleetAuthorityDb,
} from "../lib/fleet-authority";
import { getStripe } from "../lib/stripe";
import {
	getStripeEnvironmentConfig,
	resolveStripeEnvironment,
} from "../lib/stripe-environment";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";
import { safeErrorMetadata } from "../lib/safe-log-metadata";
import {
	handleCheckoutCompleted,
	handleInvoicePaid,
	handlePaymentFailed,
	handleSubscriptionDeleted,
	handleSubscriptionUpdated,
} from "./stripe-entitlements";
import { stripeEventEntityKey } from "./stripe-event";
import {
	handleCreditTopUpCheckoutCompleted,
	handleCreditTopUpRefund,
} from "./stripe-top-ups";

const STRIPE_WEBHOOK_LEASE_MS = 5 * 60 * 1_000;

async function safeWebhookException(
	error: unknown,
): Promise<Record<string, unknown>> {
	try {
		return await safeErrorMetadata(error);
	} catch {
		return { metadataUnavailable: true };
	}
}

function safeStripeEventType(type: string): string {
	return /^[a-z][a-z0-9_.]{0,79}$/.test(type) ? type : "unknown";
}

function stripeFailureReceipt(exception: Record<string, unknown>): string {
	// This D1 receipt is read by operators. Keep it short and content-free even
	// when the Stripe SDK or a downstream query embeds customer data in an error.
	return JSON.stringify({
		kind: exception.kind,
		name: exception.name,
		code: exception.code,
		message: exception.message,
		metadataUnavailable: exception.metadataUnavailable,
	});
}

export async function handleStripeWebhook(
	c: Context<{ Bindings: CloudflareEnv }>,
	stripeEnvironment: StripeEnvironment,
): Promise<Response> {
	const env = c.env;
	try {
		assertFleetAuthorityAvailable(env);
	} catch (error) {
		if (error instanceof FleetAuthorityUnavailableError) {
			return c.json(
				{ error: error.message },
				error.reason === "disabled" ? 404 : 503,
			);
		}
		throw error;
	}
	if (resolveBillingSettlementMode(env) !== "managed") {
		return c.json({ error: "Stripe settlement is disabled" }, 404);
	}
	const stripeConfig = getStripeEnvironmentConfig(env, stripeEnvironment);
	const stripe = await getStripe(stripeConfig.secretKey);

	// Verify webhook signature
	const sig = c.req.header("stripe-signature");
	if (!sig) {
		return c.json({ error: "Missing stripe-signature header" }, 400);
	}

	const rawBody = await c.req.text();
	let event: Stripe.Event;

	try {
		event = await stripe.webhooks.constructEventAsync(
			rawBody,
			sig,
			stripeConfig.webhookSecret,
		);
	} catch (err) {
		console.error(
			JSON.stringify({
				event: "stripe.webhook.signature_failed",
				stripeEnvironment,
				exception: await safeWebhookException(err),
			}),
		);
		return c.json({ error: "Invalid signature" }, 400);
	}

	const activeEnvironment = resolveStripeEnvironment(env);
	if (activeEnvironment !== stripeEnvironment) {
		return c.json({
			received: true,
			ignoredInactiveEnvironment: stripeEnvironment,
		});
	}

	const db = resolveFleetAuthorityDb(env);
	const nowMs = Date.now();
	const now = new Date(nowMs).toISOString();
	const receipt = await claimStripeWebhookEvent(db, {
		eventId: stripeEnvironment === "live" ? event.id : `test:${event.id}`,
		eventType: event.type,
		entityKey:
			stripeEnvironment === "live"
				? stripeEventEntityKey(event)
				: `test:${stripeEventEntityKey(event)}`,
		eventCreatedAt: event.created,
		now,
		leaseExpiresAt: new Date(nowMs + STRIPE_WEBHOOK_LEASE_MS).toISOString(),
	});
	if (!receipt.claimed) {
		if (receipt.event.status === "processing") {
			return c.json(
				{
					error: "Webhook event is already processing",
					retry: true,
				},
				500,
			);
		}
		return c.json({
			received: true,
			duplicate: true,
			status: receipt.event.status,
		});
	}

	try {
		if (
			await hasNewerProcessedStripeWebhookEvent(db, {
				entityKey: receipt.event.entityKey,
				eventCreatedAt: event.created,
				eventId: receipt.event.eventId,
			})
		) {
			const processed = await markStripeWebhookEventProcessed(db, {
				eventId: receipt.event.eventId,
				attemptCount: receipt.event.attemptCount,
				outcome: "skipped_stale",
				now: new Date().toISOString(),
			});
			if (!processed) throw new Error("Stripe webhook lease expired");
			return c.json({ received: true, stale: true });
		}

		let outcome = "applied";
		let billingOutcome: StripeBillingWebhookOutcome | null | undefined;
		switch (event.type) {
			case "checkout.session.completed": {
				const session = event.data.object as Stripe.Checkout.Session;
				if (session.metadata?.checkoutKind === "credit_top_up") {
					await handleCreditTopUpCheckoutCompleted(
						db,
						stripe,
						session,
						stripeEnvironment,
					);
				} else {
					billingOutcome = await handleCheckoutCompleted(
						db,
						receipt.event,
						stripe,
						session,
						stripeEnvironment,
					);
				}
				break;
			}
			case "charge.refunded": {
				const charge = event.data.object as Stripe.Charge;
				if (!(await handleCreditTopUpRefund(db, charge))) {
					outcome = "ignored_non_top_up_refund";
				}
				break;
			}
			case "customer.subscription.created":
			case "customer.subscription.updated": {
				const subscription = event.data.object as Stripe.Subscription;
				billingOutcome = await handleSubscriptionUpdated(
					db,
					receipt.event,
					stripe,
					subscription,
					stripeEnvironment,
				);
				break;
			}
			case "customer.subscription.deleted": {
				const subscription = event.data.object as Stripe.Subscription;
				billingOutcome = await handleSubscriptionDeleted(
					db,
					receipt.event,
					subscription,
					stripeEnvironment,
				);
				break;
			}
			case "invoice.payment_failed": {
				const invoice = event.data.object as Stripe.Invoice;
				billingOutcome = await handlePaymentFailed(
					db,
					receipt.event,
					stripe,
					invoice,
					stripeEnvironment,
				);
				break;
			}
			case "invoice.paid": {
				const invoice = event.data.object as Stripe.Invoice;
				billingOutcome = await handleInvoicePaid(
					db,
					receipt.event,
					stripe,
					invoice,
					stripeEnvironment,
				);
				break;
			}
			default:
				// Handle billing meter errors (event type not in SDK's discriminated union yet)
				if ((event.type as string) === "billing_meter.error_report_triggered") {
					console.error(
						JSON.stringify({
							event: "stripe.webhook.billing_meter_error_report",
							stripeEnvironment,
						}),
					);
					outcome = "observed_meter_error";
					break;
				}
				outcome = "ignored";
				if (env.ENVIRONMENT === "development") {
					console.log(`Unhandled Stripe event: ${event.type}`);
				}
		}
		if (billingOutcome) {
			return c.json(
				billingOutcome === "skipped_stale"
					? { received: true, stale: true }
					: { received: true },
			);
		}
		const processed = await markStripeWebhookEventProcessed(db, {
			eventId: receipt.event.eventId,
			attemptCount: receipt.event.attemptCount,
			outcome,
			now: new Date().toISOString(),
		});
		if (!processed) throw new Error("Stripe webhook lease expired");
	} catch (err) {
		const exception = await safeWebhookException(err);
		console.error(
			JSON.stringify({
				event: "stripe.webhook.processing_failed",
				stripeEnvironment,
				eventType: safeStripeEventType(event.type),
				exception,
			}),
		);
		await markStripeWebhookEventFailed(db, {
			eventId: receipt.event.eventId,
			attemptCount: receipt.event.attemptCount,
			error: stripeFailureReceipt(exception),
			now: new Date().toISOString(),
		});
		return c.json({ error: "Webhook processing failed" }, 500);
	}

	return c.json({ received: true });
}
