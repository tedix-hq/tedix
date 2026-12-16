/** List-price settled credit value and attributed Cloudflare cost, across organizations. */

import { and, desc, eq, gte, isNotNull, like, lt, or } from "drizzle-orm";
import {
	BILLING_METER_IDS,
	BILLING_METER_NAMES,
	type BillingMeterId,
} from "@tedix/api-contract/utils/billing-meters";
import {
	CREDIT_VALUE_EUR_MICROS,
	eurMicrosFromUsdMicros,
} from "@tedix/api-contract/utils/credit-pricing";
import type { CreditFxRate } from "@tedix/api-contract/schemas/billing";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { billingPlanVersions as schemaPlanVersions } from "../../schema/billing";
import { billingCreditConsumptions as schemaConsumptions } from "../../schema/billing-credits";
import {
	listCloudflareDailyCosts,
	type CloudflareDailyCost,
} from "./cloudflare-costs";
import { parseCreditFx } from "./credit-pool";

export type PlatformMeterId = BillingMeterId | "ai";
const PLATFORM_METER_IDS = [...BILLING_METER_IDS, "ai"] as const;

const PLATFORM_METER_NAMES: Record<PlatformMeterId, string> = {
	...BILLING_METER_NAMES,
	ai: "AI",
};

/** Unmatched Cloudflare service names stay visible as unassigned cost. */
const PLATFORM_METER_PRODUCTS: Record<PlatformMeterId, string[]> = {
	tool_runs: ["dynamic workers"],
	background_work: ["containers"],
	storage: [
		"r2",
		"d1",
		"workers kv",
		"kv storage",
		"vectorize",
		"hyperdrive",
		"secrets store",
	],
	ai: ["workers ai"],
};

export type PlatformMeterMargin = {
	meter: PlatformMeterId;
	name: string;
	/** Credits charged on this meter across every organization in the window. */
	revenueCredits: number;
	/** revenueCredits at list price (1 credit = EUR 0.01). */
	revenueEurMicros: number;
	/** USD micros Cloudflare billed for the products attributed to the meter. */
	costUsdMicros: number;
	/** costUsdMicros converted with the pinned FX; null without a rate. */
	costEurMicros: number | null;
	marginMicros: number | null;
	/** Basis points of revenue kept after cost; null without FX or revenue. */
	marginBps: number | null;
	attributedServices: string[];
};

export type PlatformCostMargin = {
	from: string;
	to: string;
	products: CloudflareDailyCost[];
	meters: PlatformMeterMargin[];
	unattributed: { service: string; costUsdMicros: number }[];
	fx: CreditFxRate | null;
};

function dayAfter(day: string): string {
	const next = new Date(`${day}T00:00:00Z`);
	next.setUTCDate(next.getUTCDate() + 1);
	return next.toISOString().slice(0, 10);
}

function consumptionMeter(row: {
	kind: string;
	sourceRef: string;
}): PlatformMeterId | null {
	if (row.kind === "ai") return "ai";
	for (const meter of BILLING_METER_IDS) {
		if (row.sourceRef.startsWith(`meter:${meter}:`)) return meter;
	}
	// Tool-run wallet charges predate the meter:<id> settle refs.
	if (row.sourceRef.startsWith("wallet:")) return "tool_runs";
	return null;
}

export async function latestCreditFx(
	db: DbQueryClient,
): Promise<CreditFxRate | null> {
	const planVersions = coreTable(db, schemaPlanVersions);
	const rows = await db
		.select({ creditFx: planVersions.creditFx })
		.from(planVersions)
		.where(
			and(isNotNull(planVersions.creditFx), eq(planVersions.status, "active")),
		)
		.orderBy(desc(planVersions.createdAt))
		.limit(25);
	for (const row of rows) {
		const fx = parseCreditFx(row.creditFx);
		if (fx) return fx;
	}
	return null;
}

export async function getPlatformCostMargin(
	db: DbQueryClient,
	window: { from: string; to: string },
): Promise<PlatformCostMargin> {
	const consumptions = coreTable(db, schemaConsumptions);
	const [products, charges, fx] = await Promise.all([
		listCloudflareDailyCosts(db, window.from, window.to),
		db
			.select({
				kind: consumptions.kind,
				sourceRef: consumptions.sourceRef,
				credits: consumptions.credits,
			})
			.from(consumptions)
			.where(
				and(
					gte(consumptions.createdAt, `${window.from}T00:00:00.000Z`),
					lt(consumptions.createdAt, `${dayAfter(window.to)}T00:00:00.000Z`),
					or(
						eq(consumptions.kind, "ai"),
						like(consumptions.sourceRef, "meter:%"),
						like(consumptions.sourceRef, "wallet:%"),
					),
				),
			),
		latestCreditFx(db),
	]);

	const revenueCredits = new Map<PlatformMeterId, number>();
	for (const meter of PLATFORM_METER_IDS) revenueCredits.set(meter, 0);
	for (const row of charges) {
		const meter = consumptionMeter(row);
		if (meter)
			revenueCredits.set(meter, (revenueCredits.get(meter) ?? 0) + row.credits);
	}

	const costByService = new Map<string, number>();
	for (const row of products)
		costByService.set(
			row.service,
			(costByService.get(row.service) ?? 0) + row.costMicros,
		);

	const serviceToMeter = new Map<string, PlatformMeterId>();
	for (const meter of PLATFORM_METER_IDS)
		for (const service of PLATFORM_METER_PRODUCTS[meter])
			serviceToMeter.set(service, meter);

	const costUsdByMeter = new Map<PlatformMeterId, number>();
	const attributedServices = new Map<PlatformMeterId, string[]>();
	const unattributed: { service: string; costUsdMicros: number }[] = [];
	for (const [service, costUsdMicros] of costByService) {
		const meter = serviceToMeter.get(service.toLowerCase());
		if (!meter) {
			unattributed.push({ service, costUsdMicros });
			continue;
		}
		costUsdByMeter.set(meter, (costUsdByMeter.get(meter) ?? 0) + costUsdMicros);
		const list = attributedServices.get(meter);
		if (list) list.push(service);
		else attributedServices.set(meter, [service]);
	}
	unattributed.sort((a, b) => b.costUsdMicros - a.costUsdMicros);

	const meters = PLATFORM_METER_IDS.map((meter): PlatformMeterMargin => {
		const credits = revenueCredits.get(meter) ?? 0;
		const revenueEurMicros = credits * CREDIT_VALUE_EUR_MICROS;
		const costUsdMicros = costUsdByMeter.get(meter) ?? 0;
		const costEurMicros =
			fx && costUsdByMeter.has(meter)
				? eurMicrosFromUsdMicros(costUsdMicros, fx.microUsdPerEur)
				: null;
		const marginMicros =
			costEurMicros === null ? null : revenueEurMicros - costEurMicros;
		return {
			meter,
			name: PLATFORM_METER_NAMES[meter],
			revenueCredits: credits,
			revenueEurMicros,
			costUsdMicros,
			costEurMicros,
			marginMicros,
			marginBps:
				marginMicros === null || revenueEurMicros <= 0
					? null
					: Math.round((marginMicros * 10_000) / revenueEurMicros),
			attributedServices: (attributedServices.get(meter) ?? []).sort(),
		};
	});

	return {
		from: window.from,
		to: window.to,
		products,
		meters,
		unattributed,
		fx,
	};
}
