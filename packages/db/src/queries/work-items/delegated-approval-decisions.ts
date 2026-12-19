import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { and, desc, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { tediApprovalRequests as d1TediApprovalRequests } from "../../schema/approvals";
import {
	workInteractions as d1WorkInteractions,
	workInteractionResponses as d1WorkInteractionResponses,
} from "../../schema/work-interactions";
import { prefixedColumns } from "../../utils/select";
import { readAuditEventById } from "../audit-delivery/read";
import { auditWriteTable } from "../audit-delivery/tables";
import { interactionAuditTime, interactionJsonType } from "./interaction-store";

/** The owner's one list, including decisions made by either kind of delegate. */
export async function listDecidedForYou(
	db: DbQueryClient,
	p: { orgId: string; ownerId: string; limit: number; before?: string },
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const rows = await db
		.select({
			source: sql<"interaction">`'interaction'`.as("decision_source"),
			id: workInteractionResponses.id,
			requestId: sql<string>`${workInteractions.id}`.as("request_id"),
			subject: workInteractions.subject,
			body: workInteractionResponses.body,
			decision:
				sql<string>`coalesce(${jsonRead(db, workInteractionResponses.metadata, ["cardAction"], "text")},'Answered')`.as(
					"decision_choice",
				),
			decidedAt: workInteractionResponses.respondedAt,
			workItemId: workInteractions.workItemId,
			metadata: workInteractions.metadata,
			undoneAt: sql<
				string | null
			>`coalesce(${jsonRead(db, workInteractions.metadata, ["delegatedApprovalUndoneAt"], "text")}, (SELECT ${jsonRead(db, sql`a.metadata`, ["undoneAt"], "text")} FROM audit_events a WHERE a.organization_id=${workInteractions.orgId} AND a.id='delegated-undo:interaction:' || ${workInteractions.orgId} || ':' || ${workInteractions.id}))`.as(
				"undone_at",
			),
		})
		.from(workInteractions)
		.innerJoin(
			workInteractionResponses,
			and(
				eq(workInteractionResponses.orgId, workInteractions.orgId),
				eq(workInteractionResponses.interactionId, workInteractions.id),
				eq(workInteractionResponses.resolvesRequest, true),
				eq(workInteractionResponses.responderType, workInteractions.targetType),
				eq(workInteractionResponses.responderId, workInteractions.targetId),
			),
		)
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				eq(workInteractions.delegatedOwnerId, p.ownerId),
				p.before
					? sql`${workInteractionResponses.respondedAt} || ':' || ${workInteractionResponses.id} < ${p.before}`
					: undefined,
			),
		)
		.orderBy(
			desc(workInteractionResponses.respondedAt),
			desc(workInteractionResponses.id),
		)
		.limit(p.limit + 1);
	const runtime = await db
		.select({
			source: sql<"runtime">`'runtime'`.as("decision_source"),
			id: sql<string>`'runtime:' || ${tediApprovalRequests.id}`.as(
				"decision_id",
			),
			requestId: tediApprovalRequests.id,
			subject: tediApprovalRequests.description,
			body: sql<string>`coalesce(${tediApprovalRequests.resolution},'No reason recorded')`.as(
				"decision_reason",
			),
			decision: tediApprovalRequests.status,
			decidedAt: sql<string>`${tediApprovalRequests.resolvedAt}`.as(
				"decided_at",
			),
			workItemId: sql<
				string | null
			>`${jsonRead(db, tediApprovalRequests.payload, ["workItemId"], "text")}`.as(
				"work_item_id",
			),
			metadata: tediApprovalRequests.payload,
			undoneAt: sql<
				string | null
			>`${jsonRead(db, tediApprovalRequests.payload, ["delegatedApprovalUndoneAt"], "text")}`.as(
				"undone_at",
			),
		})
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, p.orgId),
				sql`(${tediApprovalRequests.status} IN ('approved','rejected') OR (${tediApprovalRequests.status}='cancelled' AND ${interactionJsonType(db, tediApprovalRequests.payload, ["delegatedApprovalUndoneAt"])} IS NOT NULL))`,
				eq(tediApprovalRequests.delegatedOwnerId, p.ownerId),
				p.before
					? sql`${tediApprovalRequests.resolvedAt} || ':runtime:' || ${tediApprovalRequests.id} < ${p.before}`
					: undefined,
			),
		)
		.orderBy(
			desc(tediApprovalRequests.resolvedAt),
			desc(tediApprovalRequests.id),
		)
		.limit(p.limit + 1);
	const combined = [...rows, ...runtime].sort((a, b) =>
		`${b.decidedAt}:${b.id}`.localeCompare(`${a.decidedAt}:${a.id}`),
	);
	const page = combined.slice(0, p.limit);
	const evidence = await Promise.all(
		page.map(async ({ metadata, body, ...row }) => {
			const receipt = DelegatedApprovalReceiptSchema.safeParse(
				metadata.delegatedApproval,
			).data;
			if (!receipt) return null;
			let decision = row.decision;
			if (row.source === "runtime" && row.undoneAt) {
				let recordedStatus = metadata.delegatedDecisionStatus;
				// Older rows retained the choice only in the original decision audit.
				if (
					!recordedStatus &&
					typeof metadata.delegatedDecisionId === "string"
				) {
					const event = await readAuditEventById(
						db,
						p.orgId,
						metadata.delegatedDecisionId,
					);
					if (
						event?.action === "approval_request.delegated_decision" &&
						event.resourceId === row.requestId
					)
						recordedStatus = event.metadata?.status;
				}
				if (recordedStatus === "approved" || recordedStatus === "rejected")
					decision = recordedStatus;
			}
			return { ...row, decision, receipt: { ...receipt, reason: body } };
		}),
	);
	return {
		data: evidence.filter((entry) => entry !== null),
		nextBefore:
			combined.length > p.limit && page.length
				? `${page.at(-1)!.decidedAt}:${page.at(-1)!.id}`
				: null,
	};
}

export async function getDelegatedRuntimeApproval(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select(prefixedColumns(tediApprovalRequests, "approval"))
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, orgId),
				eq(tediApprovalRequests.id, id),
			),
		)
		.limit(1);
	return row ?? null;
}

/** Withdraw authority without erasing the decision or replaying its effect. */
export async function undoDelegatedApproval(
	db: DbQueryClient,
	p: {
		orgId: string;
		ownerId: string;
		requestId: string;
		source: "interaction" | "runtime";
		now: string;
	},
) {
	const token = crypto.randomUUID();
	const workInteractions = coreTable(db, d1WorkInteractions);
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const auditEvents = auditWriteTable(db);
	const table =
		p.source === "interaction" ? workInteractions : tediApprovalRequests;
	const metadata =
		p.source === "interaction"
			? workInteractions.metadata
			: tediApprovalRequests.payload;
	const fence = and(
		eq(table.orgId, p.orgId),
		eq(table.id, p.requestId),
		sql`${jsonRead(db, metadata, ["delegatedApproval", "ownerId"], "text")}=${p.ownerId}`,
	);
	const [prior] = await db
		.select({ metadata })
		.from(table)
		.where(fence)
		.limit(1);
	if (!prior) return false;
	if (typeof prior.metadata.delegatedApprovalUndoneAt === "string") return true;
	const auditId = `delegated-undo:${p.source}:${p.orgId}:${p.requestId}`;
	if (await readAuditEventById(db, p.orgId, auditId)) return true;
	const changed = sql`${jsonRead(db, metadata, ["delegatedApprovalUndoId"], "text")}=${token}`;
	const undonePayload = {
		delegatedApprovalUndoneAt: p.now,
		delegatedApprovalUndoId: token,
	};
	const update =
		p.source === "interaction"
			? db
					.update(workInteractions)
					.set({
						metadata:
							coreStore(db) === "postgres"
								? sql`${metadata} || ${jsonParameter(db, undonePayload)}`
								: sql`json_set(${metadata},'$.delegatedApprovalUndoneAt',${p.now},'$.delegatedApprovalUndoId',${token})`,
					})
					.where(
						and(
							fence,
							eq(workInteractions.status, "resolved"),
							sql`${interactionJsonType(db, metadata, ["delegatedApprovalUndoneAt"])} IS NULL`,
						),
					)
			: db
					.update(tediApprovalRequests)
					.set({
						status: "cancelled",
						payload:
							coreStore(db) === "postgres"
								? sql`${metadata} || ${jsonParameter(db, undonePayload)}`
								: sql`json_set(${metadata},'$.delegatedApprovalUndoneAt',${p.now},'$.delegatedApprovalUndoId',${token})`,
					})
					.where(
						and(
							fence,
							sql`${tediApprovalRequests.status} IN ('approved','rejected')`,
							sql`${interactionJsonType(db, metadata, ["delegatedApprovalUndoneAt"])} IS NULL`,
						),
					);
	await db.batch([
		update,
		db
			.insert(auditEvents)
			.select(
				db
					.select({
						id: sql<string>`${auditId}`.as("id"),
						organizationId: table.orgId,
						actorId: sql<string>`${p.ownerId}`.as("actor_id"),
						actorType: sql<string>`'user'`.as("actor_type"),
						action: sql<string>`'delegated_approval.undone'`.as("action"),
						resourceType:
							sql<string>`${p.source === "interaction" ? "work_interaction" : "approval_request"}`.as(
								"resource_type",
							),
						resourceId: table.id,
						metadata: sql<
							Record<string, JsonValue>
						>`${jsonParameter(db, { source: p.source, receipt: prior.metadata.delegatedApproval ?? null, completedEffectsRetained: true, undoneAt: p.now })}`.as(
							"metadata",
						),
						timestamp: sql<Date>`${interactionAuditTime(db, p.now)}`.as(
							"timestamp",
						),
					})
					.from(table)
					.where(
						and(
							fence,
							p.source === "interaction"
								? eq(workInteractions.status, "resolved")
								: changed,
						),
					),
			)
			.onConflictDoNothing(),
	]);
	const record = await readAuditEventById(db, p.orgId, auditId);
	return Boolean(record);
}
