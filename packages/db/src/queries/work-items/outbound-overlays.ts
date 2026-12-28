import { anyIds } from "../../core-store/pg-sql";
import { workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import {
	OutboundStateSchema,
	type OutboundRecord,
	type OutboundState,
} from "@tedix/api-contract/schemas/outbound";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

export type OutboundInteractionOverlay = {
	interactionId: string;
	workItemId: string;
	subject: string;
	status: OutboundState["status"];
	record: OutboundRecord;
};

export function buildOutboundInteractionOverlaysStatement(
	db: DbQueryClient,
	orgId: string,
	interactionIds: readonly string[],
) {
	return db
		.select({
			interactionId: sql<string>`${workInteractions.id}`.as("interaction_id"),
			workItemId: sql<string>`${workItems.id}`.as("work_item_id"),
			metadata: workItems.metadata,
			title: workItems.title,
			projectId: workItems.projectId,
			version: workItems.version,
		})
		.from(workInteractions)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, workInteractions.orgId),
				eq(workItems.id, workInteractions.workItemId),
			),
		)
		.where(
			and(
				eq(workInteractions.orgId, orgId),
				anyIds(workInteractions.id, interactionIds),
				eq(workItems.workKind, "outbound"),
			),
		);
}

export function parseOutboundInteractionOverlayRows(
	rows: Awaited<ReturnType<typeof buildOutboundInteractionOverlaysStatement>>,
): OutboundInteractionOverlay[] {
	const overlays: OutboundInteractionOverlay[] = [];
	for (const row of rows) {
		const parsed = OutboundStateSchema.safeParse(row.metadata?.outbound);
		if (parsed.success && parsed.data.interactionId === row.interactionId)
			overlays.push({
				interactionId: row.interactionId,
				workItemId: row.workItemId,
				subject:
					`Review ${parsed.data.draft.channel}: ${parsed.data.draft.subject || parsed.data.draft.recipient}`.slice(
						0,
						300,
					),
				status: parsed.data.status,
				record: {
					workItemId: row.workItemId,
					title: row.title,
					projectId: row.projectId,
					version: row.version,
					outbound: parsed.data,
				},
			});
	}
	return overlays;
}

/** Projection only: the original Interaction's prompt, author and metadata stay immutable. */
export async function outboundInteractionOverlays(
	db: DbQueryClient,
	orgId: string,
	interactionIds: string[],
) {
	const ids = [...new Set(interactionIds)];
	if (!ids.length) return [];
	return parseOutboundInteractionOverlayRows(
		await buildOutboundInteractionOverlaysStatement(db, orgId, ids),
	);
}
