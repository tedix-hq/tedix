import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { jsonRead } from "../core-store/pg-sql";
import { organizations } from "../schema-pg/tables/access";

/** Atomic organization-wide UTC-day reservations; failed inference keeps its reservation. */
export async function reserveDeckRankingBudget(
	db: DbQueryClient,
	input: {
		organizationId: string;
		amountMicros: number;
		dailyLimitMicros: number;
	},
) {
	return (await reserveDeckRankingSlots(db, { ...input, maxCards: 1 })) === 1;
}

/** Reserve up to maxCards in one write, including a partial remaining daily allowance. */
export async function reserveDeckRankingSlots(
	db: DbQueryClient,
	input: {
		organizationId: string;
		amountMicros: number;
		dailyLimitMicros: number;
		maxCards: number;
	},
) {
	if (
		!Number.isSafeInteger(input.amountMicros) ||
		input.amountMicros <= 0 ||
		!Number.isSafeInteger(input.dailyLimitMicros) ||
		input.dailyLimitMicros < input.amountMicros ||
		!Number.isSafeInteger(input.maxCards) ||
		input.maxCards <= 0
	)
		return 0;
	const today = sql`to_char(timezone('UTC', now()), 'YYYY-MM-DD')`;
	const day = jsonRead(organizations.metadata, ["deckRankerBudget", "day"]);
	const reserved = jsonRead(
		organizations.metadata,
		["deckRankerBudget", "reservedMicros"],
		"number",
	);
	const used = sql`case when ${day} = ${today}
 then case when ${reserved} = trunc(${reserved}) and ${reserved} >= 0
 then ${reserved} else NULL end else 0 end`;
	// least() ignores NULL, so a corrupt counter needs its own NULL case.
	const slots = sql`case when (${used}) is null then NULL else least(${input.maxCards}::bigint, trunc((${input.dailyLimitMicros}::bigint - (${used})) / ${input.amountMicros}::bigint)::bigint) end`;
	const [row] = await db
		.update(organizations)
		.set({
			metadata: sql`jsonb_set(coalesce(${organizations.metadata}, '{}'::jsonb), '{deckRankerBudget}',
 jsonb_build_object('day', ${today}, 'reservedMicros', (${used}) + (${slots}) * ${input.amountMicros}::bigint, 'lastReservedCards', ${slots}), true)`,
		})
		.where(and(eq(organizations.id, input.organizationId), sql`${slots} > 0`))
		.returning({
			slots:
				sql<number>`${jsonRead(organizations.metadata, ["deckRankerBudget", "lastReservedCards"], "number")}`.mapWith(
					Number,
				),
		});
	return row?.slots ?? 0;
}
