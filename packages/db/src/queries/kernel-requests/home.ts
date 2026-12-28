import { isMemberSubject } from "../member-subject";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	kernelRequests,
	kernelRuntimeEvents,
	kernelRuntimeRuns,
} from "../../schema-pg/tables/kernel";
import { scoped } from "./request-guards";
import type { KernelRequestScope } from "./transition-types";

/** Atomically fence source publication against cancellation, rebriefing and successor Attempts. */
export async function publishKernelRequestReport(
	db: DbQueryClient,
	p: KernelRequestScope & {
		expectedVersion: number;
		acceptanceKey: string;
		attemptId: string;
		workItemId: string;
		intentId: string;
		conversationId: string;
		runId: string;
		messageId: string;
		payload: Record<string, JsonValue>;
		now: string;
	},
) {
	const { snapshot } = kernelRequests;
	await db
		.insert(kernelRuntimeEvents)
		.select(
			db
				.select({
					id: sql<string>`${p.intentId}`.as("id"),
					organizationId: kernelRequests.organizationId,
					kind: sql<"message.completed">`'message.completed'`.as("kind"),
					conversationId: sql<string>`${p.conversationId}`.as(
						"conversation_id",
					),
					runId: sql<string>`${p.runId}`.as("run_id"),
					messageId: sql<string>`${p.messageId}`.as("message_id"),
					payload:
						sql`${sql.param(p.payload, kernelRuntimeEvents.payload)}::jsonb`.as(
							"payload",
						),
					runtimeBackend: sql<"custom">`'custom'`.as("runtime_backend"),
					createdAt: sql<string>`${p.now}`.as("created_at"),
				})
				.from(kernelRequests)
				.where(
					and(
						scoped(p),
						eq(kernelRequests.version, p.expectedVersion),
						sql`${snapshot} ->> 'acceptanceKey' = ${p.acceptanceKey}`,
						sql`${snapshot} #>> '{delivery,intentId}' = ${p.intentId}`,
						sql`${snapshot} #>> '{delivery,status}' = 'pending'`,
						sql`EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id=${p.organizationId} AND ${isMemberSubject(sql`m.user_id`, p.ownerUserId)} AND m.status='active')`,
						sql`(NOT EXISTS (SELECT 1 FROM kernel_conversation_grants g WHERE g.organization_id=${p.organizationId} AND g.conversation_id=${p.conversationId}) OR EXISTS (SELECT 1 FROM kernel_conversation_grants g WHERE g.organization_id=${p.organizationId} AND g.conversation_id=${p.conversationId} AND g.grantee_descope_user_id=${p.ownerUserId}))`,
						sql`EXISTS (SELECT 1 FROM work_items w WHERE w.org_id=${p.organizationId} AND w.id=${p.workItemId} AND w.disposition != 'cancelled')`,
						sql`EXISTS (SELECT 1 FROM work_attempts a WHERE a.org_id=${p.organizationId} AND a.work_item_id=${p.workItemId} AND a.id=${p.attemptId} AND a.outcome='succeeded' AND NOT EXISTS (SELECT 1 FROM work_attempts n WHERE n.org_id=a.org_id AND n.work_item_id=a.work_item_id AND n.attempt_number > a.attempt_number))`,
					),
				),
		)
		.onConflictDoNothing({ target: kernelRuntimeEvents.id });
	return (
		await db
			.select()
			.from(kernelRuntimeEvents)
			.where(
				and(
					eq(kernelRuntimeEvents.id, p.intentId),
					eq(kernelRuntimeEvents.organizationId, p.organizationId),
					eq(kernelRuntimeEvents.conversationId, p.conversationId),
					eq(kernelRuntimeEvents.runId, p.runId),
					sql`${kernelRuntimeEvents.payload} #>> '{metadata,requestId}' = ${p.id}`,
				),
			)
			.limit(1)
	)[0];
}

/** Internal source adapter; public reads continue through the Home conversation ACL. */
export async function getHomeKernelRequest(
	db: DbQueryClient,
	organizationId: string,
	runId: string,
) {
	return (
		await db
			.select()
			.from(kernelRequests)
			.where(
				and(
					eq(kernelRequests.id, `home:${runId}`),
					eq(kernelRequests.organizationId, organizationId),
					eq(kernelRequests.sourceKind, "home"),
					eq(kernelRequests.sourceId, runId),
				),
			)
			.limit(1)
	)[0];
}

/** Field-only projection preserves concurrent run metadata and never changes execution settlement. */
export async function projectKernelRequestOnHomeRun(
	db: DbQueryClient,
	row: typeof kernelRequests.$inferSelect,
) {
	const { metadata } = kernelRuntimeRuns;
	await db
		.update(kernelRuntimeRuns)
		.set({
			metadata: sql`jsonb_set(
				jsonb_set(coalesce(${metadata}, '{}'::jsonb), '{kernelRequestAcceptance}', ${sql.param(row.snapshot, kernelRequests.snapshot)}::jsonb),
				'{kernelRequestId}', to_jsonb(${row.id}::text)
			)`,
		})
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, row.organizationId),
				eq(kernelRuntimeRuns.id, row.sourceId),
			),
		);
}
