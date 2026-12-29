import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { and, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	ownerOnlyAskClass,
	requiresOwnerApproval,
} from "@tedix/api-contract/utils/human-only-ask";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { type WorkItem } from "../../schema/work-items";
import {
	evidenceRequestNote,
	missingKey,
	requestTargetName,
	supplierDetail,
} from "./check-suppliers";
import { checkPrerequisiteSubject } from "@tedix/api-contract/utils/request-outlives-work";
import { buildBlockInteraction } from "./run-block-statements";
import {
	routeRunQuestion,
	workAccountableHuman,
	workAnswerer,
	type QuestionJudge,
} from "./run-block-waits";

/** What a parked Check lacks, or undefined for any other blocker. */
function checkPrerequisiteOf(
	item: Pick<WorkItem, "metadata" | "reviewOfWorkItemId">,
	block: Record<string, unknown>,
) {
	if (item.metadata?.reviewStep !== "check" || block.checkPrerequisite !== true)
		return;
	return {
		person: block.supplierKind === "person",
		workId:
			block.supplierKind === "runner"
				? null
				: (item.reviewOfWorkItemId ?? null),
		name: typeof block.supplier === "string" ? block.supplier : undefined,
	};
}

/**
 * A recipient may become available after settlement. Attach the request and
 * its run-block pointer together; a concurrent sweep or Work edit wins at most
 * once. Covers held questions and held review handoffs on user- and
 * tedi-owned Work.
 */
export async function reconcileUnassignedRunQuestions(
	db: DbQueryClient,
	orgId: string,
	at: string,
	{
		deadlineMs = Infinity,
		judge,
		workItemId,
	}: {
		deadlineMs?: number;
		judge?: QuestionJudge;
		workItemId?: string;
	} = {},
) {
	const items = workItems;
	const field = (name: string, kind: "text" | "number" = "text") =>
		jsonRead(items.metadata, ["runBlock", name], kind);
	const pending = and(
		eq(items.orgId, orgId),
		workItemId ? eq(items.id, workItemId) : undefined,
		eq(items.disposition, "accepted"),
		inArray(items.accountableOwnerType, ["user", "tedi"]),
		sql`${field("version", "number")} = ${items.version}
			AND (${field("kind")} = 'person' OR ${field("handoff")} IS NOT NULL)`,
		isNull(field("interactionId")),
	);
	let after = "";
	let attached = 0;
	while (Date.now() < deadlineMs) {
		const rows = await db
			.select({
				orgId: items.orgId,
				title: items.title,
				description: items.description,
				reviewPolicy: items.reviewPolicy,
				acceptanceContract: items.acceptanceContract,
				id: items.id,
				version: items.version,
				accountableOwnerType: items.accountableOwnerType,
				accountableOwnerId: items.accountableOwnerId,
				stewardType: items.stewardType,
				stewardId: items.stewardId,
				metadata: items.metadata,
				reviewOfWorkItemId: items.reviewOfWorkItemId,
			})
			.from(items)
			.where(and(pending, gt(items.id, after)))
			.orderBy(items.id)
			.limit(25);
		for (const item of rows) {
			if (Date.now() >= deadlineMs) return attached;
			const block = item.metadata?.runBlock;
			if (!isRecord(block) || typeof block.settledAt !== "string") continue;
			const question =
				block.kind === "person" && typeof block.question === "string"
					? block.question
					: null;
			const handoff =
				block.kind !== "person" && typeof block.handoff === "string"
					? block.handoff
					: null;
			if (!question && !handoff) continue;
			const check = checkPrerequisiteOf(item, block);
			const route = question
				? await routeRunQuestion(db, item, question, at, check, judge)
				: null;
			const target = route ? route.target : await workAnswerer(db, item);
			if (!target || Date.now() >= deadlineMs) continue;
			const missing =
				check && typeof block.missing === "string" ? block.missing : null;
			const detail =
				(missing && typeof block.supplier === "string"
					? supplierDetail({
							supplier: block.supplier,
							asked: await requestTargetName(db, orgId, target),
							missing,
						})
					: route?.detail) ??
				`Waiting for the ${target.type === "user" ? "Work steward" : "verification delegate"} to review this blocker: ${handoff}`;
			const id = crypto.randomUUID();
			const notify = check && target.type === "tedi";
			const updatedBlock = jsonWrite(
				notify
					? jsonWrite(items.metadata, ["runBlock", "helpDelivery"], "pending")
					: items.metadata,
				["runBlock", "interactionId"],
				id,
			);
			const [updated] = await db.batch([
				db
					.update(items)
					.set({
						metadata: jsonWrite(
							updatedBlock,
							["runBlock", "detail"],
							notify ? `Unanswered — ${detail}` : detail,
						),
					})
					.where(
						and(
							pending,
							eq(items.id, item.id),
							eq(items.version, item.version),
							question
								? sql`${field("question")} = ${question}`
								: sql`${field("handoff")} = ${handoff}`,
							sql`${field("settledAt")} = ${block.settledAt}`,
						),
					)
					.returning({ id: items.id }),
				...buildBlockInteraction(db, {
					orgId,
					id,
					target,
					subject: check ? checkPrerequisiteSubject : undefined,
					metadata: missing ? { missing: missingKey(missing) } : undefined,
					prompt: route?.prompt ?? handoff!,
					at,
					kind: route ? "question" : "handoff",
					expiresAt: route?.expiresAt ?? null,
					route: route ?? undefined,
					fence: and(
						eq(items.orgId, orgId),
						eq(items.id, item.id),
						sql`${field("interactionId")} = ${id}`,
					),
				}),
			]);
			if (updated.length) {
				attached++;
				announceCommittedWorkItemChange(orgId, item.id);
			}
		}
		if (rows.length < 25) return attached;
		after = rows.at(-1)!.id;
	}
	return attached;
}

/**
 * Move open run-blocker questions that reached the accountable owner without
 * an owner-only class to the Work's named answerer. A request's recipient is
 * immutable, so the owner's copy is withdrawn and the answerer is asked in
 * the same batch. If a Check has no eligible agent, withdraw the owner's copy
 * and leave the Check waiting with no request attached.
 */
export async function rerouteOwnerRunQuestions(
	db: DbQueryClient,
	orgId: string,
	at: string,
	{
		deadlineMs = Infinity,
		workItemId,
	}: { deadlineMs?: number; workItemId?: string } = {},
) {
	const items = workItems;
	const interactions = workInteractions;
	const field = (name: string, kind: "text" | "number" = "text") =>
		jsonRead(items.metadata, ["runBlock", name], kind);
	let moved = 0;
	for (let after = ""; Date.now() < deadlineMs;) {
		const rows = await db
			.select({
				orgId: items.orgId,
				title: items.title,
				description: items.description,
				reviewPolicy: items.reviewPolicy,
				acceptanceContract: items.acceptanceContract,
				id: items.id,
				version: items.version,
				accountableOwnerType: items.accountableOwnerType,
				accountableOwnerId: items.accountableOwnerId,
				stewardType: items.stewardType,
				stewardId: items.stewardId,
				metadata: items.metadata,
				reviewOfWorkItemId: items.reviewOfWorkItemId,
				requestId: sql<string>`${interactions.id}`.as("request_id"),
				requestVersion: sql<number>`${interactions.version}`.as(
					"request_version",
				),
				requestSubject: sql<string>`${interactions.subject}`
					.mapWith(interactions.subject)
					.as("request_subject"),
				requestDisposition: sql<string | null>`${jsonRead(
					interactions.metadata,
					["triage", "disposition"],
				)}`.as("request_disposition"),
			})
			.from(items)
			.innerJoin(
				interactions,
				and(
					eq(interactions.orgId, items.orgId),
					eq(interactions.workItemId, items.id),
					sql`${interactions.id} = ${field("interactionId")}`,
				),
			)
			.where(
				and(
					eq(items.orgId, orgId),
					workItemId ? eq(items.id, workItemId) : undefined,
					eq(items.disposition, "accepted"),
					eq(items.accountableOwnerType, "user"),
					sql`${field("kind")} = 'person' AND ${field("version", "number")} = ${items.version}`,
					eq(interactions.status, "open"),
					eq(interactions.kind, "question"),
					eq(interactions.creatorType, "system"),
					eq(interactions.targetType, "user"),
					or(
						isNull(jsonRead(interactions.metadata, ["returnedFromLead"])),
						and(
							sql`${jsonRead(items.metadata, ["reviewStep"])} = 'check'`,
							sql`${jsonRead(items.metadata, ["runBlock", "checkPrerequisite"], "boolean")} = true`,
						),
					),
					sql`${interactions.targetId} = ${items.accountableOwnerId}`,
					sql`${jsonRead(interactions.metadata, ["source"])} = 'work-run-block'`,
					sql`(${interactions.expiresAt} IS NULL OR ${interactions.expiresAt} > ${at})`,
					gt(items.id, after),
				),
			)
			.orderBy(items.id)
			.limit(50);
		for (const row of rows) {
			if (Date.now() >= deadlineMs) break;
			const block = row.metadata?.runBlock;
			if (!isRecord(block) || typeof block.question !== "string") continue;
			const check = checkPrerequisiteOf(row, block);
			// A Check says itself whether only a person can supply it. Any other
			// question stays when Clef judged it owner-only or its words name an
			// owner-only class.
			if (
				check
					? check.person
					: row.requestDisposition === "owner" ||
						requiresOwnerApproval(row) ||
						ownerOnlyAskClass({ subject: block.question }) !== null
			)
				continue;

			const route = await routeRunQuestion(
				db,
				row,
				block.question,
				at,
				check,
				async () => "investigate",
			);
			const target = route.target;
			if (
				(!target && !check) ||
				(target?.type === "user" && target.id === row.accountableOwnerId)
			)
				continue;
			const notify = check && target?.type === "tedi";
			const missing =
				check && typeof block.missing === "string" ? block.missing : null;
			const id = target ? crypto.randomUUID() : null;
			const fence = crypto.randomUUID();
			const [, updated] = await db.batch([
				db
					.update(interactions)
					.set({
						status: "cancelled",
						cancelledAt: at,
						resolutionFence: fence,
						version: sql`${interactions.version}+1`,
					})
					.where(
						and(
							eq(interactions.orgId, orgId),
							eq(interactions.id, row.requestId),
							eq(interactions.version, row.requestVersion),
							eq(interactions.status, "open"),
							sql`EXISTS (SELECT 1 FROM ${items}
								WHERE ${items.orgId} = ${orgId} AND ${items.id} = ${row.id}
								AND ${items.version} = ${row.version} AND ${items.disposition} = 'accepted'
								AND ${field("interactionId")} = ${row.requestId})`,
						),
					),
				db
					.update(items)
					.set({
						metadata: jsonWrite(
							jsonWrite(
								notify
									? jsonWrite(
											items.metadata,
											["runBlock", "helpDelivery"],
											"pending",
										)
									: items.metadata,
								["runBlock", "interactionId"],
								id,
							),
							["runBlock", "detail"],
							notify ? `Unanswered — ${route.detail}` : route.detail,
						),
					})
					.where(
						and(
							eq(items.orgId, orgId),
							eq(items.id, row.id),
							eq(items.version, row.version),
							sql`${field("interactionId")} = ${row.requestId}`,
							sql`EXISTS (SELECT 1 FROM ${interactions} withdrawn
							WHERE withdrawn.org_id = ${orgId} AND withdrawn.id = ${row.requestId}
							AND withdrawn.resolution_fence = ${fence})`,
						),
					)
					.returning({ id: items.id }),
				...(target && id
					? buildBlockInteraction(db, {
							orgId,
							id,
							target,
							subject: check ? checkPrerequisiteSubject : row.requestSubject,
							metadata: missing ? { missing: missingKey(missing) } : undefined,
							prompt:
								missing && check?.workId
									? `${route.prompt}\n\n${evidenceRequestNote({ workItemId: check.workId, missing, attaches: false })}`
									: route.prompt,
							at,
							kind: "question",
							expiresAt: route.expiresAt,
							route: {
								judgment: null,
								ownerClass: null,
								answererRole: route.answererRole,
							},
							reroutedFrom: row.requestId,
							fence: and(
								eq(items.orgId, orgId),
								eq(items.id, row.id),
								sql`${field("interactionId")} = ${id}`,
							),
						})
					: []),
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
