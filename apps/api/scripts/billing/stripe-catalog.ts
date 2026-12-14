import { readFileSync } from "node:fs";
import {
	CREDIT_VALUE_EUR_MICROS,
	TOP_UP_VALID_MONTHS,
} from "@tedix/api-contract/utils/credit-pricing";
import { z } from "zod";

const text = z.string().trim().min(1).max(500);
const key = z
	.string()
	.regex(/^[a-z][a-z0-9_]*$/)
	.max(80);
const amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const httpsUrl = z.url().refine((value) => value.startsWith("https://"), {
	message: "Expected an HTTPS URL",
});

/** Pay-as-you-go credits are metered under this event (see billing/credit-consumption). */
export const CREDIT_METER_EVENT_NAME = "tedix_credits";

/** One credit in EUR cents: EUR 0.01. */
export const CREDIT_UNIT_AMOUNT_CENTS = CREDIT_VALUE_EUR_MICROS / 10_000;

/**
 * The approved one-time top-up packs (owner approval 19 Nov 2026). The lookup
 * keys match billing_top_up_pack_versions rows seeded by the credits backfill
 * migration, so checkout resolves the price D1 sells.
 */
export const CREDIT_TOP_UP_PACKS = [1_000, 5_000, 10_000, 25_000, 50_000].map(
	(credits) => ({
		credits,
		productKey: `credit_top_up_${credits}`,
		name: `${credits.toLocaleString("en-US")} Tedix credits`,
		unitAmount: credits * CREDIT_UNIT_AMOUNT_CENTS,
		lookupKey: `tedix_credits_${credits}_eur_v1`,
		validMonths: TOP_UP_VALID_MONTHS,
	}),
);

/** Product keys of the retired daily-boost packs, archived on apply. */
export const RETIRED_PRODUCT_KEY_PREFIX = "inference_capacity_";
/** Product key of the retired token overage product, archived on apply. */
export const RETIRED_TOKEN_OVERAGE_PRODUCT_KEY = "token_overage";

/** One plan: its organization fee and the unit prices sold beside it. */
const StripeBillingPlanSchema = z.strictObject({
	key,
	name: text,
	/** The organization fee, in EUR cents. */
	monthlyAmount: amount,
	annualAmount: amount,
	/** Each builder seat a month. Approvers and viewers are free. */
	builderSeatAmount: amount.optional(),
	/** Each active agent a month. */
	activeAgentAmount: amount.optional(),
	/** A lower price for each active agent above `aboveAgents`. */
	activeAgentVolume: z
		.strictObject({
			aboveAgents: z.number().int().positive(),
			amount,
		})
		.optional(),
	/** Group plans: each organization in the group a month. */
	perOrganizationAmount: amount.optional(),
});

/** Operator configuration for plan prices and presentation. */
export const StripeBillingCatalogSchema = z
	.strictObject({
		version: z.literal(1),
		catalogVersion: z.number().int().positive(),
		currency: z.literal("eur"),
		priceLabel: text,
		meter: z.strictObject({ displayName: text }),
		payAsYouGo: z.strictObject({ productName: text, nickname: text }),
		plans: z.array(StripeBillingPlanSchema).min(1).max(100),
		portal: z.strictObject({
			name: text,
			headline: text,
			privacyPolicyUrl: httpsUrl,
			termsOfServiceUrl: httpsUrl,
		}),
	})
	.superRefine((catalog, ctx) => {
		const keys = [
			"pay_as_you_go_credits",
			RETIRED_TOKEN_OVERAGE_PRODUCT_KEY,
			...catalog.plans.map((plan) => plan.key),
			...planUnitPrices(catalog).map((price) => price.productKey),
			...CREDIT_TOP_UP_PACKS.map((pack) => pack.productKey),
		];
		if (
			catalog.plans.some(
				(plan) =>
					plan.activeAgentVolume && plan.activeAgentAmount === undefined,
			)
		) {
			ctx.addIssue({
				code: "custom",
				message: "An active-agent volume price needs an active-agent price",
			});
		}
		if (
			new Set(keys).size !== keys.length ||
			catalog.plans.some((plan) =>
				plan.key.startsWith(RETIRED_PRODUCT_KEY_PREFIX),
			)
		) {
			ctx.addIssue({
				code: "custom",
				message: "Product keys must be unique, including reserved product keys",
			});
		}
	});

/** A monthly per-unit price sold beside a plan's organization fee. */
export interface PlanUnitPrice {
	planKey: string;
	productKey: string;
	name: string;
	lookupKey: string;
	unit: "builder_seat" | "active_agent" | "organization";
	unitAmount: number;
	/** Graduated tiers: up to `upTo` units at the first amount, then the second. */
	volume: { upTo: number; unitAmount: number } | null;
}

/**
 * The builder seat, active-agent and per-organization prices of each plan.
 * Their lookup keys never match a plan price lookup key, so a subscription
 * still resolves its plan from the organization fee price alone.
 */
export function planUnitPrices(catalog: {
	catalogVersion: number;
	plans: z.infer<typeof StripeBillingPlanSchema>[];
}): PlanUnitPrice[] {
	return catalog.plans.flatMap((plan) => {
		const units = [
			{
				unit: "builder_seat",
				label: "builder seat",
				unitAmount: plan.builderSeatAmount,
				volume: null,
			},
			{
				unit: "active_agent",
				label: "active agent",
				unitAmount: plan.activeAgentAmount,
				volume: plan.activeAgentVolume
					? {
							upTo: plan.activeAgentVolume.aboveAgents,
							unitAmount: plan.activeAgentVolume.amount,
						}
					: null,
			},
			{
				unit: "organization",
				label: "organization",
				unitAmount: plan.perOrganizationAmount,
				volume: null,
			},
		] as const;
		return units.flatMap(({ unit, label, unitAmount, volume }) =>
			unitAmount === undefined
				? []
				: [
						{
							planKey: plan.key,
							productKey: `${plan.key}_${unit}`,
							name: `${plan.name} ${label}`,
							lookupKey: `tedix_${plan.key}_${unit}_month_v${catalog.catalogVersion}`,
							unit,
							unitAmount,
							volume,
						},
					],
		);
	});
}

export function loadBillingCatalog(
	args: string[],
	env: Record<string, string | undefined>,
) {
	const positions = args.flatMap((arg, index) =>
		arg === "--catalog" ? [index] : [],
	);
	if (positions.length > 1) throw new Error("Pass --catalog only once");
	const argumentPath = positions.length ? args[positions[0]! + 1] : undefined;
	if (positions.length && (!argumentPath || argumentPath.startsWith("--"))) {
		throw new Error("--catalog requires a JSON file path");
	}
	const path = argumentPath ?? env.STRIPE_BILLING_CATALOG_FILE?.trim();
	if (!path)
		throw new Error(
			"Missing billing catalog: pass --catalog <private JSON file> or STRIPE_BILLING_CATALOG_FILE",
		);
	return StripeBillingCatalogSchema.parse(
		JSON.parse(readFileSync(path, "utf8")),
	);
}
