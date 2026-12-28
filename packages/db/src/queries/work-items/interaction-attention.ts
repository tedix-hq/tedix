import { workInteractionAttention } from "../../schema-pg/tables/work-interactions";
/** The stored attention verdict of one Work interaction request. */
import { and, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

export type WorkInteractionAttentionRow =
	typeof workInteractionAttention.$inferSelect;

export interface SetWorkInteractionAttentionParams {
	orgId: string;
	interactionId: string;
	kind: WorkInteractionAttentionRow["kind"];
	need: string | null;
	asks: number | null;
	decidedAt: string;
}

/** Store (or replace) the attention verdict of one question. */
export async function setWorkInteractionAttention(
	db: DbQueryClient,
	p: SetWorkInteractionAttentionParams,
): Promise<void> {
	const values = {
		kind: p.kind,
		need: p.need,
		asks: p.asks,
		decidedAt: p.decidedAt,
	};
	await db
		.insert(workInteractionAttention)
		.values({ orgId: p.orgId, interactionId: p.interactionId, ...values })
		.onConflictDoUpdate({
			target: [
				workInteractionAttention.orgId,
				workInteractionAttention.interactionId,
			],
			set: values,
		});
}

/** The attention verdict of one question, or null when none was stored. */
export async function getWorkInteractionAttention(
	db: DbQueryClient,
	p: { orgId: string; interactionId: string },
): Promise<WorkInteractionAttentionRow | null> {
	return (
		(
			await db
				.select()
				.from(workInteractionAttention)
				.where(
					and(
						eq(workInteractionAttention.orgId, p.orgId),
						eq(workInteractionAttention.interactionId, p.interactionId),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}
