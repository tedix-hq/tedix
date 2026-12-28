/** Top-up pack readers: active one-time packs and exact pack versions. */

import { and, asc, eq, gt, lte, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import { billingTopUpPackVersions } from "../../schema-pg/tables/billing";

function topUpPackColumns(pack: typeof billingTopUpPackVersions) {
	return {
		id: pack.id,
		packKey: pack.packKey,
		version: pack.version,
		name: pack.name,
		currency: pack.currency,
		priceMicros: pack.priceMicros,
		credits: pack.credits,
		validMonths: pack.validMonths,
		stripeLookupKey: pack.stripeLookupKey,
	};
}

export interface TopUpPackRow {
	id: string;
	packKey: string;
	version: number;
	name: string;
	currency: string;
	priceMicros: number;
	credits: number;
	validMonths: number;
	stripeLookupKey: string;
}

/** Active one-time top-up packs for one Stripe environment, smallest first. */
export async function listActiveTopUpPacks(
	db: DbClient,
	input: { stripeEnvironment: "test" | "live"; now: string },
): Promise<TopUpPackRow[]> {
	const newer = alias(billingTopUpPackVersions, "newer");
	return db
		.select(topUpPackColumns(billingTopUpPackVersions))
		.from(billingTopUpPackVersions)
		.where(
			and(
				eq(billingTopUpPackVersions.stripeEnvironment, input.stripeEnvironment),
				eq(billingTopUpPackVersions.status, "active"),
				lte(billingTopUpPackVersions.effectiveAt, input.now),
				notExists(
					db
						.select({ one: sql`1` })
						.from(newer)
						.where(
							and(
								eq(newer.packKey, billingTopUpPackVersions.packKey),
								eq(
									newer.stripeEnvironment,
									billingTopUpPackVersions.stripeEnvironment,
								),
								eq(newer.status, "active"),
								lte(newer.effectiveAt, input.now),
								gt(newer.version, billingTopUpPackVersions.version),
							),
						),
				),
			),
		)
		.orderBy(asc(billingTopUpPackVersions.credits));
}

export async function getTopUpPackVersion(
	db: DbClient,
	input: { id: string; stripeEnvironment: "test" | "live" },
): Promise<TopUpPackRow | null> {
	const [row] = await db
		.select(topUpPackColumns(billingTopUpPackVersions))
		.from(billingTopUpPackVersions)
		.where(
			and(
				eq(billingTopUpPackVersions.id, input.id),
				eq(billingTopUpPackVersions.stripeEnvironment, input.stripeEnvironment),
			),
		)
		.limit(1);
	return row ?? null;
}
