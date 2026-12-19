#!/usr/bin/env bun
/**
 * Audit or reconcile the complete Tedix Stripe Billing projection.
 *
 * Dry-run (default), from apps/api with STRIPE_TEST_SECRET_KEY (or
 * STRIPE_SECRET_KEY with --live) set in the environment, lists the prices an
 * apply would create:
 *   bun run scripts/billing/reconcile-stripe.ts --catalog /private/billing.json
 *
 * Apply missing resources/configuration:
 *   bun run scripts/billing/reconcile-stripe.ts --catalog /private/billing.json --apply
 *
 * Installation coordinates come from the environment: STRIPE_EXPECTED_ACCOUNT_ID
 * (the Stripe account the projection must live in), TEDIX_API_URL (webhook
 * origin) and TEDIX_OS_URL (billing portal return origin).
 *
 * This script is deliberately idempotent. It locates every managed resource by
 * metadata before creating anything. Each plan sells a monthly organization
 * fee plus monthly builder seat, active-agent and (Group) per-organization
 * prices; approvers and viewers take no seat. Usage is sold in Tedix credits
 * (1 credit = EUR 0.01): one-time top-up packs, and a pay-as-you-go credit
 * meter for organizations that opt in. The retired daily-boost packs and the
 * token overage price/meter are archived, never deleted.
 */

import Stripe from "stripe";
import type { ReconcileContext } from "./reconcile-stripe-context";
import {
	ensureLicensedPrice,
	ensurePayAsYouGoPrice,
	ensureTopUpPrice,
	ensureUnitPrice,
} from "./reconcile-stripe-prices";
import {
	ensureMeter,
	ensurePortalConfiguration,
	ensureProduct,
	ensureWebhook,
} from "./reconcile-stripe-resources";
import {
	CREDIT_TOP_UP_PACKS,
	loadBillingCatalog,
	planUnitPrices,
} from "./stripe-catalog";

// Validate the complete operator-owned projection before credentials or network.
const catalogConfig = loadBillingCatalog(process.argv.slice(2), process.env);

const stripeEnvironment = process.argv.includes("--live") ? "live" : "test";
const secretKey =
	stripeEnvironment === "live"
		? process.env.STRIPE_SECRET_KEY
		: process.env.STRIPE_TEST_SECRET_KEY;
if (!secretKey) {
	throw new Error(
		`Missing ${stripeEnvironment === "live" ? "STRIPE_SECRET_KEY" : "STRIPE_TEST_SECRET_KEY"}`,
	);
}
if (
	(stripeEnvironment === "test" && !secretKey.startsWith("sk_test_")) ||
	(stripeEnvironment === "live" && !secretKey.startsWith("sk_live_"))
) {
	throw new Error(`Stripe key does not match --${stripeEnvironment} mode`);
}

const apply = process.argv.includes("--apply");

function requiredEnv(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) {
		throw new Error(`Missing ${name}: set it in the environment`);
	}
	return value;
}

const apiUrl = requiredEnv("TEDIX_API_URL");
const webhookUrl = `${apiUrl}/webhooks/stripe${stripeEnvironment === "test" ? "/test" : ""}`;
const osUrl = requiredEnv("TEDIX_OS_URL");
const expectedStripeAccountId = requiredEnv("STRIPE_EXPECTED_ACCOUNT_ID");
const catalogVersion = catalogConfig.catalogVersion;
const paygProductKey = "pay_as_you_go_credits";
const context: ReconcileContext = {
	stripe: new Stripe(secretKey, {
		httpClient: Stripe.createFetchHttpClient(),
	}),
	apply,
	catalogConfig,
	managedMetadata: {
		tedix_managed: "true",
		tedix_catalog_version: String(catalogVersion),
	},
	missingPrices: [],
};
const { stripe, missingPrices } = context;

async function main() {
	const account = await stripe.accounts.retrieveCurrent();
	if (account.id !== expectedStripeAccountId) {
		throw new Error(
			`Refusing to reconcile Stripe account ${account.id}; expected ${expectedStripeAccountId}`,
		);
	}
	const meter = await ensureMeter(context);
	const paygProduct = await ensureProduct(
		context,
		paygProductKey,
		catalogConfig.payAsYouGo.productName,
	);
	const paygPrice = await ensurePayAsYouGoPrice(
		context,
		paygProduct.id,
		meter.id,
	);
	const catalog = [];
	for (const plan of catalogConfig.plans) {
		const product = await ensureProduct(context, plan.key, plan.name);
		const monthlyPrice = await ensureLicensedPrice(context, {
			productId: product.id,
			planKey: plan.key,
			interval: "month",
			unitAmount: plan.monthlyAmount,
		});
		const annualPrice = await ensureLicensedPrice(context, {
			productId: product.id,
			planKey: plan.key,
			interval: "year",
			unitAmount: plan.annualAmount,
		});
		catalog.push({
			planKey: plan.key,
			productId: product.id,
			monthlyPriceId: monthlyPrice?.id ?? null,
			annualPriceId: annualPrice?.id ?? null,
		});
	}
	const unitPriceCatalog = [];
	for (const unit of planUnitPrices(catalogConfig)) {
		const product = await ensureProduct(context, unit.productKey, unit.name);
		const price = await ensureUnitPrice(context, product.id, unit);
		unitPriceCatalog.push({
			planKey: unit.planKey,
			unit: unit.unit,
			productId: product.id,
			priceId: price?.id ?? null,
			lookupKey: unit.lookupKey,
		});
	}
	const topUpCatalog = [];
	for (const pack of CREDIT_TOP_UP_PACKS) {
		const product = await ensureProduct(context, pack.productKey, pack.name);
		const price = await ensureTopUpPrice(context, {
			productId: product.id,
			credits: pack.credits,
			lookupKey: pack.lookupKey,
			unitAmount: pack.unitAmount,
			validMonths: pack.validMonths,
		});
		topUpCatalog.push({
			credits: pack.credits,
			productId: product.id,
			priceId: price?.id ?? null,
			lookupKey: pack.lookupKey,
		});
	}
	const webhook = await ensureWebhook(context, webhookUrl);
	const portal = await ensurePortalConfiguration(context, osUrl);

	console.log(
		JSON.stringify(
			{
				mode: apply ? "applied" : "audit",
				stripeEnvironment,
				accountId: account.id,
				catalogVersion,
				meterId: meter.id,
				payAsYouGoProductId: paygProduct.id,
				payAsYouGoPriceId: paygPrice?.id ?? null,
				webhook: {
					id: webhook.id,
					url: webhook.url,
					enabledEvents: webhook.enabled_events,
				},
				portalConfigurationId: portal.id,
				catalog,
				unitPriceCatalog,
				topUpCatalog,
				missingPrices,
			},
			null,
			2,
		),
	);
}

await main();
