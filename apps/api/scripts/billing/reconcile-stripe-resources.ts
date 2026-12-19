import type Stripe from "stripe";
import type { ReconcileContext } from "./reconcile-stripe-context";
import { CREDIT_METER_EVENT_NAME } from "./stripe-catalog";

const requiredWebhookEvents: Stripe.WebhookEndpointCreateParams.EnabledEvent[] =
	[
		"checkout.session.completed",
		"charge.refunded",
		"customer.subscription.created",
		"customer.subscription.updated",
		"customer.subscription.deleted",
		"invoice.paid",
		"invoice.payment_failed",
	];

export async function ensureMeter({
	stripe,
	apply,
	catalogConfig,
}: ReconcileContext): Promise<Stripe.Billing.Meter> {
	const meterEventName = CREDIT_METER_EVENT_NAME;
	const meters = await stripe.billing.meters
		.list({ limit: 100 })
		.autoPagingToArray({ limit: 10_000 });
	const existing = meters.find((meter) => meter.event_name === meterEventName);
	if (existing) return existing;
	if (!apply) throw new Error(`Missing Stripe meter: ${meterEventName}`);
	return stripe.billing.meters.create(
		{
			display_name: catalogConfig.meter.displayName,
			event_name: meterEventName,
			default_aggregation: { formula: "sum" },
			customer_mapping: {
				event_payload_key: "stripe_customer_id",
				type: "by_id",
			},
			value_settings: { event_payload_key: "value" },
		},
		{
			idempotencyKey: `tedix:billing:v${catalogConfig.catalogVersion}:meter:${meterEventName}`,
		},
	);
}

export async function ensureProduct(
	{ stripe, apply, catalogConfig, managedMetadata }: ReconcileContext,
	key: string,
	name: string,
): Promise<Stripe.Product> {
	const products = await stripe.products
		.list({ limit: 100 })
		.autoPagingToArray({ limit: 10_000 });
	const existing = products.find(
		(product) => product.metadata.tedix_plan_key === key,
	);
	if (existing) {
		if (existing.name !== name || existing.metadata.tedix_managed !== "true") {
			if (!apply) {
				throw new Error(`Stripe product needs reconciliation: ${existing.id}`);
			}
			return stripe.products.update(existing.id, {
				name,
				metadata: { ...managedMetadata, tedix_plan_key: key },
			});
		}
		return existing;
	}
	if (!apply) throw new Error(`Missing Stripe product: ${key}`);
	return stripe.products.create(
		{
			name,
			metadata: { ...managedMetadata, tedix_plan_key: key },
		},
		{
			idempotencyKey: `tedix:billing:v${catalogConfig.catalogVersion}:product:${key}`,
		},
	);
}

export async function ensureWebhook(
	{ stripe, apply }: ReconcileContext,
	webhookUrl: string,
): Promise<Stripe.WebhookEndpoint> {
	const endpoints = await stripe.webhookEndpoints
		.list({ limit: 100 })
		.autoPagingToArray({ limit: 10_000 });
	const existing = endpoints.find((endpoint) => endpoint.url === webhookUrl);
	if (!existing) {
		throw new Error(
			`Missing ${webhookUrl}; create it in Stripe so its signing secret can be stored before running this script`,
		);
	}
	const enabled = new Set(existing.enabled_events);
	const missing = requiredWebhookEvents.filter((event) => !enabled.has(event));
	if (missing.length === 0) return existing;
	if (!apply) {
		throw new Error(`Stripe webhook is missing events: ${missing.join(", ")}`);
	}
	return stripe.webhookEndpoints.update(existing.id, {
		enabled_events: [
			...new Set([...existing.enabled_events, ...requiredWebhookEvents]),
		] as Stripe.WebhookEndpointUpdateParams.EnabledEvent[],
	});
}

export async function ensurePortalConfiguration(
	{ stripe, apply, catalogConfig, managedMetadata }: ReconcileContext,
	osUrl: string,
): Promise<Stripe.BillingPortal.Configuration> {
	const configurations = await stripe.billingPortal.configurations
		.list({ limit: 100 })
		.autoPagingToArray({ limit: 10_000 });
	const existing = configurations.find(
		(configuration) => configuration.metadata?.tedix_managed === "true",
	);
	const params: Stripe.BillingPortal.ConfigurationCreateParams = {
		name: catalogConfig.portal.name,
		default_return_url: osUrl,
		business_profile: {
			headline: catalogConfig.portal.headline,
			privacy_policy_url: catalogConfig.portal.privacyPolicyUrl,
			terms_of_service_url: catalogConfig.portal.termsOfServiceUrl,
		},
		features: {
			customer_update: {
				enabled: true,
				allowed_updates: ["address", "email", "name", "tax_id"],
			},
			invoice_history: { enabled: true },
			payment_method_update: { enabled: true },
			subscription_cancel: {
				enabled: true,
				mode: "at_period_end",
				proration_behavior: "none",
				cancellation_reason: {
					enabled: true,
					options: [
						"too_expensive",
						"missing_features",
						"switched_service",
						"unused",
						"other",
					],
				},
			},
			subscription_update: { enabled: false },
		},
		metadata: managedMetadata,
	};
	if (existing) {
		if (existing.default_return_url === osUrl) return existing;
		if (!apply) {
			throw new Error(`Stripe portal needs reconciliation: ${existing.id}`);
		}
		return stripe.billingPortal.configurations.update(existing.id, params);
	}
	if (!apply) throw new Error("Missing Tedix Billing Portal configuration");
	return stripe.billingPortal.configurations.create(params);
}
