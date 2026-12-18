import type Stripe from "stripe";

/**
 * Ordering key for stale-event suppression. Staleness only means anything
 * WITHIN one entity-state stream — events whose handlers write the same
 * state. Subscription-entitlement events (checkout completion + every
 * customer.subscription.*) share the `sub:` stream, so an old subscription
 * snapshot cannot overwrite a newer one. Invoice events are keyed per
 * INVOICE (`invoice:`), never per subscription: a newer invoice event must
 * not suppress an older unprocessed subscription change (Stripe delivery is
 * unordered), and two different invoices for one subscription must never
 * suppress each other (each carries its own idempotent side effects, e.g.
 * plan-period credit grants).
 */
export function stripeEventEntityKey(event: Stripe.Event): string {
	const object = event.data.object as { id?: string };
	if (event.type === "checkout.session.completed") {
		const session = event.data.object as Stripe.Checkout.Session;
		if (session.metadata?.checkoutKind === "credit_top_up") {
			return `top-up:${session.id}`;
		}
		const subscriptionId =
			typeof session.subscription === "string"
				? session.subscription
				: session.subscription?.id;
		return `sub:${subscriptionId ?? session.id}`;
	}
	if (event.type.startsWith("customer.subscription.")) {
		return `sub:${(event.data.object as Stripe.Subscription).id}`;
	}
	if (event.type.startsWith("invoice.")) {
		const invoice = event.data.object as Stripe.Invoice;
		return `invoice:${invoice.id}`;
	}
	if (event.type === "charge.refunded") {
		return `top-up-refund:${(event.data.object as Stripe.Charge).id}`;
	}
	return object.id ?? event.id;
}
