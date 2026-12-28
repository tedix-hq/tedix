import { and, eq, lt, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { organizations } from "../schema-pg/tables/access";
import { gatewayLogIngestionCursors } from "../schema-pg/tables/platform";
import { tedis } from "../schema-pg/tables/tedis";
import type { NewGatewayLogIngestionCursor } from "../schema/tedi-usage";
import { pgTextArray } from "../core-store/pg-sql";

export async function loadKnownGatewayAttributionIds(
	db: DbClient,
	input: { organizationIds: string[]; tediIds: string[] },
): Promise<{ organizationIds: string[]; tediIds: string[] }> {
	const organizationRows = input.organizationIds.length
		? await db
				.select({ id: organizations.id })
				.from(organizations)
				.where(
					sql`${organizations.id} = ANY(${pgTextArray(input.organizationIds)}::text[])`,
				)
		: [];
	const tediRows = input.tediIds.length
		? await db
				.select({ id: tedis.id })
				.from(tedis)
				.where(sql`${tedis.id} = ANY(${pgTextArray(input.tediIds)}::text[])`)
		: [];
	return {
		organizationIds: organizationRows.map(({ id }) => id),
		tediIds: tediRows.map(({ id }) => id),
	};
}

export async function getGatewayLogIngestionCursor(
	db: DbClient,
	gatewayId: string,
) {
	const [row] = await db
		.select()
		.from(gatewayLogIngestionCursors)
		.where(eq(gatewayLogIngestionCursors.gatewayId, gatewayId))
		.limit(1);
	return row ?? null;
}

/**
 * Advance only from the exact cursor observed before the page was fetched.
 * Two cron fires may ingest the same rows, but only one can acknowledge them;
 * the loser must re-read rather than page on a stale provider offset.
 */
export async function advanceGatewayLogIngestionCursor(
	db: DbClient,
	input: Required<
		Pick<
			NewGatewayLogIngestionCursor,
			"gatewayId" | "lastLogCreatedAt" | "lastLogId" | "updatedAt"
		>
	> & {
		expected: Pick<
			NewGatewayLogIngestionCursor,
			"lastLogCreatedAt" | "lastLogId"
		> | null;
	},
): Promise<boolean> {
	if (
		input.expected &&
		input.lastLogCreatedAt <= input.expected.lastLogCreatedAt
	)
		return false;
	if (!input.expected) {
		const rows = await db
			.insert(gatewayLogIngestionCursors)
			.values({
				gatewayId: input.gatewayId,
				lastLogCreatedAt: input.lastLogCreatedAt,
				lastLogId: input.lastLogId,
				updatedAt: input.updatedAt,
			})
			.onConflictDoNothing({ target: gatewayLogIngestionCursors.gatewayId })
			.returning({ gatewayId: gatewayLogIngestionCursors.gatewayId });
		return rows.length === 1;
	}
	const rows = await db
		.update(gatewayLogIngestionCursors)
		.set({
			lastLogCreatedAt: input.lastLogCreatedAt,
			lastLogId: input.lastLogId,
			updatedAt: input.updatedAt,
		})
		.where(
			and(
				eq(gatewayLogIngestionCursors.gatewayId, input.gatewayId),
				eq(
					gatewayLogIngestionCursors.lastLogCreatedAt,
					input.expected.lastLogCreatedAt,
				),
				eq(gatewayLogIngestionCursors.lastLogId, input.expected.lastLogId),
				lt(gatewayLogIngestionCursors.lastLogCreatedAt, input.lastLogCreatedAt),
			),
		)
		.returning({ gatewayId: gatewayLogIngestionCursors.gatewayId });
	return rows.length === 1;
}
