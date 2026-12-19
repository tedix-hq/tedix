import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { jsonParameter, jsonRead, jsonWrite } from "../../core-store/dialect";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../../schema/kernel-runtime-runs";
import {
	kernelRequests as d1KernelRequests,
	type KernelRequestRow,
} from "../../schema/kernel-requests";
import { kernelRuntimeEvents as d1KernelRuntimeEvents } from "../../schema/runtime-event-ledgers";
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
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	const kernelRequests = coreTable(db, d1KernelRequests);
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
					payload: jsonParameter(db, p.payload).as("payload"),
					runtimeBackend: sql<"custom">`'custom'`.as("runtime_backend"),
					createdAt: sql<string>`${p.now}`.as("created_at"),
				})
				.from(kernelRequests)
				.where(
					and(
						scoped(db, p),
						eq(kernelRequests.version, p.expectedVersion),
						sql`${jsonRead(db, kernelRequests.snapshot, ["acceptanceKey"])} = ${p.acceptanceKey}`,
						sql`${jsonRead(db, kernelRequests.snapshot, ["delivery", "intentId"])} = ${p.intentId}`,
						sql`${jsonRead(db, kernelRequests.snapshot, ["delivery", "status"])} = 'pending'`,
						sql`EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id=${p.organizationId} AND m.descope_user_id=${p.ownerUserId} AND m.status='active')`,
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
					sql`${jsonRead(db, kernelRuntimeEvents.payload, ["metadata", "requestId"])} = ${p.id}`,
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
	const kernelRequests = coreTable(db, d1KernelRequests);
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
	row: KernelRequestRow,
) {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	await db
		.update(kernelRuntimeRuns)
		.set({
			metadata: jsonWrite(
				db,
				jsonWrite(
					db,
					kernelRuntimeRuns.metadata,
					["kernelRequestAcceptance"],
					row.snapshot,
				),
				["kernelRequestId"],
				row.id,
			),
		})
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, row.organizationId),
				eq(kernelRuntimeRuns.id, row.sourceId),
			),
		);
}
