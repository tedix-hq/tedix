import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { runnerCapabilitySchema } from "@tedix/api-contract/schemas/runner-routing";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { reportedRunnerCapability } from "@tedix/api-contract/utils/runner-requirements";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { closedRequestNote } from "./closed-work-requests";
import { checkPrerequisiteSubject } from "@tedix/api-contract/utils/request-outlives-work";
import { buildBlockInteraction } from "./run-block-statements";
import { checkHelpTarget } from "./check-suppliers";

const knownCapability = (name: string) =>
	reportedRunnerCapability(name) ??
	runnerCapabilitySchema.safeParse(name.trim().toLowerCase()).data;

export type CapabilityQuestion = {
	capability: string;
	workItemId: string;
	/** The open question every waiting Check shares. */
	interactionId: string;
	target: { type: "tedi" | "external_agent"; id: string };
	/** Set when no such question is open yet. */
	prompt: string | null;
	detail: string;
};

/**
 * The one question that Checks missing the same capability share. It sits on
 * the open Work whose `providesCapability` planning label names it. Without
 * such Work, or someone to ask, each Check asks for its own prerequisite.
 */
export async function capabilityQuestion(
	db: DbQueryClient,
	orgId: string,
	missing: string,
): Promise<CapabilityQuestion | null> {
	const capability = knownCapability(missing);
	if (!capability) return null;
	const [work] = await db
		.select({
			id: workItems.id,
			title: workItems.title,
			orgId: workItems.orgId,
			accountableOwnerType: workItems.accountableOwnerType,
			accountableOwnerId: workItems.accountableOwnerId,
			stewardType: workItems.stewardType,
			stewardId: workItems.stewardId,
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.disposition, "accepted"),
				sql`${jsonRead(workItems.metadata, ["providesCapability"])} = ${capability}`,
			),
		)
		.orderBy(asc(workItems.createdAt), asc(workItems.id))
		.limit(1);
	if (!work) return null;
	const target = await checkHelpTarget(db, work);
	if (!target) return null;
	const [open] = await db
		.select({ id: workInteractions.id })
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, orgId),
				eq(workInteractions.workItemId, work.id),
				eq(workInteractions.targetType, target.type),
				eq(workInteractions.targetId, target.id),
				eq(workInteractions.status, "open"),
				eq(workInteractions.creatorType, "system"),
				sql`${jsonRead(workInteractions.metadata, ["source"])} = 'work-run-block'`,
				sql`${jsonRead(workInteractions.metadata, ["capability"])} = ${capability}`,
			),
		)
		.orderBy(asc(workInteractions.createdAt), asc(workInteractions.id))
		.limit(1);
	return {
		capability,
		workItemId: work.id,
		interactionId: open?.id ?? crypto.randomUUID(),
		target,
		prompt: open
			? null
			: `Independent Checks are waiting because no available runner offers ${capability}. Work ${work.id} (${work.title}) provides it. Reply with evidence once a runner has it, or complete that Work; every waiting Check then runs again. New Checks that miss ${capability} join this question.`,
		detail: `Unanswered — waiting for a runner with ${capability}, asked once for every Check on Work ${work.id} (${work.title})`,
	};
}

/** Ask the shared question once the Check `checkId` points at it. */
export function askCapabilityQuestion(
	db: DbQueryClient,
	input: {
		orgId: string;
		checkId: string;
		question: CapabilityQuestion;
		at: string;
	},
) {
	const { orgId, checkId, question, at } = input;
	if (!question.prompt) return [];
	return [
		...buildBlockInteraction(db, {
			orgId,
			id: question.interactionId,
			target: question.target,
			subject: `Provide ${question.capability} for waiting Checks`,
			prompt: question.prompt,
			at,
			kind: "question",
			expiresAt: null,
			route: { judgment: null, ownerClass: null, answererRole: "delegate" },
			capability: question.capability,
			fence: and(
				eq(workItems.orgId, orgId),
				eq(workItems.id, question.workItemId),
				eq(workItems.disposition, "accepted"),
				sql`EXISTS (SELECT 1 FROM work_items waiting WHERE waiting.org_id = ${orgId}
					AND waiting.id = ${checkId}
					AND ${jsonRead(sql`waiting.metadata`, ["runBlock", "interactionId"])} = ${question.interactionId})`,
			),
		}),
	];
}

/**
 * Move Checks that each asked for the same missing capability onto its shared
 * question. Each Check's own request is withdrawn, not answered, in the batch
 * that repoints it, so a concurrent answer or edit leaves it unchanged.
 */
export async function groupCapabilityPrerequisites(
	db: DbQueryClient,
	orgId: string,
	at: string,
	{
		deadlineMs = Infinity,
		workItemId,
	}: { deadlineMs?: number; workItemId?: string } = {},
) {
	const field = (name: string, kind: "text" | "number" = "text") =>
		jsonRead(workItems.metadata, ["runBlock", name], kind);
	let moved = 0;
	for (let after = ""; Date.now() < deadlineMs;) {
		const rows = await db
			.select({
				id: workItems.id,
				version: workItems.version,
				metadata: workItems.metadata,
				requestId: sql<string>`${workInteractions.id}`.as("request_id"),
				requestVersion: sql<number>`${workInteractions.version}`.as(
					"request_version",
				),
			})
			.from(workItems)
			.innerJoin(
				workInteractions,
				and(
					eq(workInteractions.orgId, workItems.orgId),
					eq(workInteractions.workItemId, workItems.id),
					sql`${workInteractions.id} = ${field("interactionId")}`,
				),
			)
			.where(
				and(
					eq(workItems.orgId, orgId),
					workItemId ? eq(workItems.id, workItemId) : undefined,
					eq(workItems.disposition, "accepted"),
					sql`${jsonRead(workItems.metadata, ["reviewStep"])} = 'check'`,
					sql`${field("kind")} = 'person' AND ${field("version", "number")} = ${workItems.version}`,
					isNull(field("capabilityWorkItemId")),
					eq(workInteractions.status, "open"),
					eq(workInteractions.creatorType, "system"),
					eq(workInteractions.subject, checkPrerequisiteSubject),
					gt(workItems.id, after),
				),
			)
			.orderBy(workItems.id)
			.limit(50);
		for (const row of rows) {
			if (Date.now() >= deadlineMs) break;
			const block = row.metadata?.runBlock;
			if (!isRecord(block) || typeof block.question !== "string") continue;
			// Checks parked before the capability was recorded name it here.
			const missing =
				typeof block.capability === "string"
					? block.capability
					: / \(needs ([^()]{1,200})\)\. Reply with evidence /.exec(
							block.question,
						)?.[1];
			const question = missing
				? await capabilityQuestion(db, orgId, missing)
				: null;
			if (!question) continue;
			const fence = crypto.randomUUID();
			const [, updated] = await db.batch([
				db
					.update(workInteractions)
					.set({
						status: "cancelled",
						cancelledAt: at,
						resolutionFence: fence,
						version: sql`${workInteractions.version}+1`,
					})
					.where(
						and(
							eq(workInteractions.orgId, orgId),
							eq(workInteractions.id, row.requestId),
							eq(workInteractions.version, row.requestVersion),
							eq(workInteractions.status, "open"),
						),
					),
				db
					.update(workItems)
					.set({
						metadata: jsonWrite(workItems.metadata, ["runBlock"], {
							...block,
							detail: question.detail,
							helpDelivery: "pending",
							interactionId: question.interactionId,
							capability: question.capability,
							capabilityWorkItemId: question.workItemId,
						}),
					})
					.where(
						and(
							eq(workItems.orgId, orgId),
							eq(workItems.id, row.id),
							eq(workItems.version, row.version),
							sql`${field("interactionId")} = ${row.requestId}`,
							sql`EXISTS (SELECT 1 FROM ${workInteractions} withdrawn
								WHERE withdrawn.org_id = ${orgId} AND withdrawn.id = ${row.requestId}
								AND withdrawn.resolution_fence = ${fence})`,
						),
					)
					.returning({ id: workItems.id }),
				closedRequestNote(db, {
					row: {
						id: row.requestId,
						orgId,
						workItemId: row.id,
						subject: checkPrerequisiteSubject,
					},
					reason: `Nobody answered it. ${question.detail}.`,
					metadata: { cause: "capability_grouped", answered: false },
					now: at,
					closed: eq(workInteractions.resolutionFence, fence),
				}),
				...askCapabilityQuestion(db, {
					orgId,
					checkId: row.id,
					question,
					at,
				}),
			]);
			if (updated.length) {
				moved++;
				announceCommittedWorkItemChange(orgId, row.id);
			}
		}
		if (rows.length < 50) break;
		after = rows.at(-1)!.id;
	}
	return moved;
}
