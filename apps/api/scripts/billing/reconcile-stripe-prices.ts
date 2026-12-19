import type Stripe from "stripe";
import type { ReconcileContext } from "./reconcile-stripe-context";
import { CREDIT_UNIT_AMOUNT_CENTS, type PlanUnitPrice } from "./stripe-catalog";

const PAYG_LOOKUP_KEY = "tedix_credits_payg_eur_v1";

export async function ensureLicensedPrice(
	{
		stripe,
		apply,
		catalogConfig,
		managedMetadata,
		missingPrices,
	}: ReconcileContext,
	input: {
		productId: string;
		planKey: string;
		interval: "month" | "year";
		unitAmount: number;
	},
): Promise<Stripe.Price | null> {
	const { catalogVersion, currency } = catalogConfig;
	const lookupKey = `tedix_${input.planKey}_${input.interval}_v${catalogVersion}`;
	const prices = await stripe.prices.list({
		product: input.productId,
		active: true,
		limit: 100,
	});
	// An unkeyed price with the same amount is adopted; a price keyed for
	// another catalog version is not, so each version gets its own lookup key.
	const existing = prices.data.find(
		(price) =>
			price.lookup_key === lookupKey ||
			(!price.lookup_key &&
				price.recurring?.interval === input.interval &&
				price.recurring.usage_type === "licensed" &&
				price.currency === currency &&
				price.unit_amount === input.unitAmount),
	);
	if (existing) return existing;
	if (!apply) {
		missingPrices.push(lookupKey);
		return null;
	}
	return stripe.prices.create(
		{
			product: input.productId,
			currency,
			unit_amount: input.unitAmount,
			tax_behavior: "exclusive",
			recurring: { interval: input.interval, usage_type: "licensed" },
			lookup_key: lookupKey,
			nickname: `${catalogConfig.priceLabel} ${input.planKey} ${input.interval}`,
			metadata: {
				...managedMetadata,
				tedix_plan_key: input.planKey,
				tedix_interval: input.interval,
			},
		},
		{
			idempotencyKey: `tedix:billing:v${catalogVersion}:price:${lookupKey}`,
		},
	);
}

function unitPriceMatches(
	price: Stripe.Price,
	unit: PlanUnitPrice,
	currency: string,
): boolean {
	if (
		price.currency !== currency ||
		price.type !== "recurring" ||
		price.recurring?.interval !== "month" ||
		price.recurring.usage_type !== "licensed" ||
		price.tax_behavior !== "exclusive"
	) {
		return false;
	}
	if (!unit.volume) {
		return (
			price.billing_scheme === "per_unit" &&
			price.unit_amount === unit.unitAmount
		);
	}
	const [first, rest] = price.tiers ?? [];
	return (
		price.billing_scheme === "tiered" &&
		price.tiers_mode === "graduated" &&
		price.tiers?.length === 2 &&
		first?.up_to === unit.volume.upTo &&
		first.unit_amount === unit.unitAmount &&
		rest?.up_to === null &&
		rest.unit_amount === unit.volume.unitAmount
	);
}

/** A builder seat, active-agent or per-organization price, per unit a month. */
export async function ensureUnitPrice(
	{
		stripe,
		apply,
		catalogConfig,
		managedMetadata,
		missingPrices,
	}: ReconcileContext,
	productId: string,
	unit: PlanUnitPrice,
): Promise<Stripe.Price | null> {
	const { catalogVersion, currency } = catalogConfig;
	const prices = await stripe.prices.list({
		product: productId,
		active: true,
		limit: 100,
		expand: ["data.tiers"],
	});
	const existing = prices.data.find(
		(price) => price.lookup_key === unit.lookupKey,
	);
	if (existing && !unitPriceMatches(existing, unit, currency)) {
		throw new Error(`Stripe price configuration drift: ${unit.lookupKey}`);
	}
	if (existing) return existing;
	if (!apply) {
		missingPrices.push(unit.lookupKey);
		return null;
	}
	const pricing: Pick<
		Stripe.PriceCreateParams,
		"billing_scheme" | "unit_amount" | "tiers_mode" | "tiers"
	> = unit.volume
		? {
				billing_scheme: "tiered",
				tiers_mode: "graduated",
				tiers: [
					{ up_to: unit.volume.upTo, unit_amount: unit.unitAmount },
					{ up_to: "inf", unit_amount: unit.volume.unitAmount },
				],
			}
		: { billing_scheme: "per_unit", unit_amount: unit.unitAmount };
	return stripe.prices.create(
		{
			product: productId,
			currency,
			...pricing,
			tax_behavior: "exclusive",
			recurring: { interval: "month", usage_type: "licensed" },
			lookup_key: unit.lookupKey,
			nickname: `${catalogConfig.priceLabel} ${unit.planKey} ${unit.unit.replace("_", " ")} month`,
			metadata: {
				...managedMetadata,
				tedix_plan_key: unit.planKey,
				tedix_unit: unit.unit,
				tedix_interval: "month",
			},
		},
		{
			idempotencyKey: `tedix:billing:v${catalogVersion}:price:${unit.lookupKey}`,
		},
	);
}

export async function ensureTopUpPrice(
	{
		stripe,
		apply,
		catalogConfig,
		managedMetadata,
		missingPrices,
	}: ReconcileContext,
	input: {
		productId: string;
		credits: number;
		lookupKey: string;
		unitAmount: number;
		validMonths: number;
	},
): Promise<Stripe.Price | null> {
	const prices = await stripe.prices.list({
		product: input.productId,
		active: true,
		limit: 100,
	});
	const existing = prices.data.find(
		(price) => price.lookup_key === input.lookupKey,
	);
	if (
		existing &&
		(existing.type !== "one_time" ||
			existing.currency !== "eur" ||
			existing.unit_amount !== input.unitAmount ||
			existing.tax_behavior !== "exclusive")
	) {
		throw new Error(`Stripe price configuration drift: ${input.lookupKey}`);
	}
	if (existing) return existing;
	if (!apply) {
		missingPrices.push(input.lookupKey);
		return null;
	}
	return stripe.prices.create(
		{
			product: input.productId,
			currency: "eur",
			unit_amount: input.unitAmount,
			tax_behavior: "exclusive",
			lookup_key: input.lookupKey,
			nickname: `${catalogConfig.priceLabel} ${input.credits} credits`,
			metadata: {
				...managedMetadata,
				tedix_credit_top_up: "true",
				credits: String(input.credits),
				validMonths: String(input.validMonths),
			},
		},
		{
			idempotencyKey: `tedix:billing:credit-top-up-price:${input.lookupKey}`,
		},
	);
}

export async function ensurePayAsYouGoPrice(
	{
		stripe,
		apply,
		catalogConfig,
		managedMetadata,
		missingPrices,
	}: ReconcileContext,
	productId: string,
	meterId: string,
): Promise<Stripe.Price | null> {
	const prices = await stripe.prices.list({
		product: productId,
		active: true,
		limit: 100,
	});
	const existing = prices.data.find(
		(price) => price.lookup_key === PAYG_LOOKUP_KEY,
	);
	if (
		existing &&
		(existing.currency !== "eur" ||
			existing.unit_amount !== CREDIT_UNIT_AMOUNT_CENTS ||
			existing.recurring?.usage_type !== "metered" ||
			existing.recurring.meter !== meterId ||
			existing.tax_behavior !== "exclusive" ||
			existing.transform_quantity)
	) {
		throw new Error(`Stripe price configuration drift: ${PAYG_LOOKUP_KEY}`);
	}
	if (existing) return existing;
	if (!apply) {
		missingPrices.push(PAYG_LOOKUP_KEY);
		return null;
	}
	return stripe.prices.create(
		{
			product: productId,
			currency: "eur",
			billing_scheme: "per_unit",
			unit_amount: CREDIT_UNIT_AMOUNT_CENTS,
			tax_behavior: "exclusive",
			recurring: { interval: "month", meter: meterId, usage_type: "metered" },
			nickname: catalogConfig.payAsYouGo.nickname,
			lookup_key: PAYG_LOOKUP_KEY,
			metadata: { ...managedMetadata, tedix_usage: "credits_payg" },
		},
		{ idempotencyKey: `tedix:billing:price:${PAYG_LOOKUP_KEY}` },
	);
}
