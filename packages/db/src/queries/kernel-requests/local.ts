import { and, asc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import { agentSessionRequests as d1AgentSessionRequests } from "../../schema/agent-session-requests";
import type { WorkAgentSessionHarness } from "../../schema/work-agent-sessions";
import type { KernelRequestScope } from "./transition-types";

/** Replay lookup after extraction: exact private session and source time, never an org-wide prompt scan. */
export async function listLocalRequestsForKernelCapture(
	db: DbQueryClient,
	p: {
		organizationId: string;
		userId: string;
		harness: WorkAgentSessionHarness;
		sessionKey: string;
		sourceAt: string;
	},
) {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	return db
		.select()
		.from(agentSessionRequests)
		.where(
			and(
				eq(agentSessionRequests.organizationId, p.organizationId),
				eq(agentSessionRequests.userId, p.userId),
				eq(agentSessionRequests.harness, p.harness),
				eq(agentSessionRequests.sessionKey, p.sessionKey),
				eq(agentSessionRequests.sourceAt, p.sourceAt),
			),
		)
		.orderBy(asc(agentSessionRequests.sourceKey))
		.limit(200);
}

/** Private ledger receipt; this does not assert that a local chat resumed or read a reply. */
export async function publishLocalKernelRequestReport(
	db: DbQueryClient,
	p: KernelRequestScope & {
		sourceId: string;
		expectedVersion: number;
		acceptanceKey: string;
		attemptId: string;
		workItemId: string;
		intentId: string;
		evidence: string;
		now: string;
	},
) {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const rows = await db
		.update(agentSessionRequests)
		.set({
			status: "done",
			evidence: p.evidence,
			statusChangedAt: p.now,
			updatedAt: p.now,
		})
		.where(
			and(
				eq(agentSessionRequests.organizationId, p.organizationId),
				eq(agentSessionRequests.userId, p.ownerUserId),
				eq(agentSessionRequests.id, p.sourceId),
				sql`${agentSessionRequests.status} != 'cancelled'`,
				sql`EXISTS (SELECT 1 FROM kernel_requests r WHERE r.organization_id=${p.organizationId} AND r.owner_user_id=${p.ownerUserId} AND r.id=${p.id} AND r.source_kind='agent_session_request' AND r.source_id=${p.sourceId} AND r.version=${p.expectedVersion} AND ${jsonRead(db, sql`r.snapshot`, ["acceptanceKey"])}=${p.acceptanceKey} AND ${jsonRead(db, sql`r.snapshot`, ["delivery", "intentId"])}=${p.intentId} AND ${jsonRead(db, sql`r.snapshot`, ["delivery", "status"])}='pending')`,
				sql`EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id=${p.organizationId} AND m.descope_user_id=${p.ownerUserId} AND m.status='active')`,
				sql`EXISTS (SELECT 1 FROM work_items w WHERE w.org_id=${p.organizationId} AND w.id=${p.workItemId} AND w.disposition != 'cancelled')`,
				sql`EXISTS (SELECT 1 FROM work_attempts a WHERE a.org_id=${p.organizationId} AND a.work_item_id=${p.workItemId} AND a.id=${p.attemptId} AND a.outcome='succeeded' AND NOT EXISTS (SELECT 1 FROM work_attempts n WHERE n.org_id=a.org_id AND n.work_item_id=a.work_item_id AND n.attempt_number > a.attempt_number))`,
			),
		)
		.returning();
	return rows[0];
}
