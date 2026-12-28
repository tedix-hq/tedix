import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { getMemberAccessByUserId } from "../member-reads";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";
import { workApprovalProposals, workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";

export type WorkPersonNeed = {
	kind: "answer" | "approval";
	/** The page where the person answers or decides it. */
	href: string;
};

/** Far more than one person is ever asked about one Work Item at a time. */
const MOST_NEEDS = 10;

/**
 * What this Work, or its open Check, waits for from this exact person: approvals
 * first, then questions, each oldest first. A request addressed to someone
 * else, or to nobody in particular, is not theirs.
 */
export async function readWorkPersonNeeds(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		reviewWorkItemId: string | null;
		/** The sign-in subject a chat records. */
		subject: string;
		now: string;
	},
): Promise<WorkPersonNeed[]> {
	const { orgId, subject, now } = input;
	const member = await getMemberAccessByUserId(db, orgId, subject);
	if (member?.status !== "active") return [];
	// Requests name the person's Tedix user id; older ones the sign-in subject.
	const people = member.userId ? [member.userId, subject] : [subject];
	const ids = [
		input.workItemId,
		...(input.reviewWorkItemId ? [input.reviewWorkItemId] : []),
	];
	const asks = workInteractions;
	const proposals = workApprovalProposals;
	const tools = tediApprovalRequests;
	const [proposed, toolCalls, questions] = await Promise.all([
		db
			.select({ id: proposals.id })
			.from(proposals)
			.innerJoin(
				workItems,
				and(
					eq(workItems.orgId, proposals.orgId),
					eq(workItems.id, proposals.workItemId),
					// A changed Work Item no longer waits for the older proposal.
					eq(workItems.version, proposals.workItemVersion),
				),
			)
			.where(
				and(
					eq(proposals.orgId, orgId),
					eq(proposals.approverType, "user"),
					// bound-params: two ids at most.
					inArray(proposals.approverId, people),
					eq(proposals.status, "pending"),
					// bound-params: two ids at most.
					inArray(proposals.workItemId, ids),
					gt(proposals.expiresAt, now),
				),
			)
			.orderBy(proposals.createdAt, proposals.id)
			.limit(MOST_NEEDS),
		db
			.select({ id: tools.id })
			.from(tools)
			.where(
				and(
					eq(tools.orgId, orgId),
					eq(tools.actionType, "mcp.tool_call"),
					// bound-params: two ids at most.
					inArray(tools.workItemId, ids),
					eq(tools.status, "pending"),
					gt(tools.expiresAt, now),
					// bound-params: two ids at most.
					inArray(jsonRead(tools.payload, ["approverUserId"]), people),
				),
			)
			.orderBy(tools.createdAt, tools.id)
			.limit(MOST_NEEDS),
		db
			.select({ id: asks.id })
			.from(asks)
			.where(
				and(
					eq(asks.orgId, orgId),
					// bound-params: two ids at most.
					inArray(asks.workItemId, ids),
					eq(asks.targetType, "user"),
					// bound-params: two ids at most.
					inArray(asks.targetId, people),
					eq(asks.status, "open"),
					or(isNull(asks.expiresAt), gt(asks.expiresAt, now)),
					// As on the Work card: held-back requests are not shown yet.
					sql`coalesce(${jsonRead(asks.metadata, ["notification", "state"])},'immediate') NOT IN ('deferred','bundled','suppressed')`,
				),
			)
			.orderBy(asks.createdAt, asks.id)
			.limit(MOST_NEEDS),
	]);
	const approvals = "/work?tab=needs-you&type=approvals";
	return [
		...proposed.map(({ id }): WorkPersonNeed => ({
			kind: "approval",
			href: `${approvals}&proposal=${id}`,
		})),
		...toolCalls.map(({ id }): WorkPersonNeed => ({
			kind: "approval",
			href: `${approvals}&approval=${id}`,
		})),
		...questions.map(({ id }): WorkPersonNeed => ({
			kind: "answer",
			href: `/work/interactions/${id}`,
		})),
	];
}
