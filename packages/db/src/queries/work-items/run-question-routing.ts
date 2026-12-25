import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { workInteractions, workItems } from "../../schema-pg/core";
import { and, eq, gt, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	ownerOnlyAskClass,
	requiresOwnerApproval,
} from "@tedix/api-contract/utils/human-only-ask";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import {
	missingKey,
	requestTargetName,
	supplierDetail,
} from "./check-suppliers";
import { checkPrerequisiteSubject } from "./run-block";
import { buildBlockInteraction } from "./run-block-statements";
import {
	routeRunQuestion,
	workAccountableHuman,
	workAnswerer,
	type QuestionJudge,
} from "./run-block-waits";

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
			const check =
				item.metadata?.reviewStep === "check" &&
				block.checkPrerequisite === true;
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
			const updatedBlock = jsonWrite(
				items.metadata,
				["runBlock", "interactionId"],
				id,
			);
			const [updated] = await db.batch([
				db
					.update(items)
					.set({
						metadata: jsonWrite(updatedBlock, ["runBlock", "detail"], detail),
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
 * the same batch; each step is fenced on the one before, so a concurrent
 * answer or Work edit leaves everything unchanged. Nothing is answered.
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
				requestId: sql<string>`${interactions.id}`.as("request_id"),
				requestVersion: sql<number>`${interactions.version}`.as(
					"request_version",
				),
				requestSubject: sql<string>`${interactions.subject}`.as(
					"request_subject",
				),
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
					isNull(jsonRead(interactions.metadata, ["returnedFromLead"])),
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
			const check =
				row.metadata?.reviewStep === "check" &&
				block.checkPrerequisite === true;
			// The Check said only a person can supply it, Clef already judged it
			// owner-only, or its words name an owner-only class.
			if (
				(check && block.supplierKind === "person") ||
				row.requestDisposition === "owner" ||
				requiresOwnerApproval(row) ||
				ownerOnlyAskClass({ subject: block.question }) !== null
			)
				continue;
			const target = await workAnswerer(db, row);
			if (!target) continue;
			const route = await routeRunQuestion(
				db,
				row,
				block.question,
				at,
				check,
				async () => "investigate",
			);
			if (route.target?.type !== target.type || route.target.id !== target.id)
				continue;
			const id = crypto.randomUUID();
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
						),
					),
				db
					.update(items)
					.set({
						metadata: jsonWrite(
							jsonWrite(items.metadata, ["runBlock", "interactionId"], id),
							["runBlock", "detail"],
							route.detail,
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
				...buildBlockInteraction(db, {
					orgId,
					id,
					target,
					subject: check ? checkPrerequisiteSubject : row.requestSubject,
					prompt: route.prompt,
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

export async function buildExpiredRunQuestionReview(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		interactionId: string;
		at: string;
		fence: SQL;
	},
) {
	const items = workItems;
	const [item] = await db
		.select({
			orgId: items.orgId,
			title: items.title,
			description: items.description,
			reviewPolicy: items.reviewPolicy,
			acceptanceContract: items.acceptanceContract,
			accountableOwnerType: items.accountableOwnerType,
			accountableOwnerId: items.accountableOwnerId,
			stewardType: items.stewardType,
			stewardId: items.stewardId,
			question: jsonRead(items.metadata, ["runBlock", "question"], "text"),
		})
		.from(items)
		.where(and(eq(items.orgId, input.orgId), eq(items.id, input.workItemId)));
	if (
		!item?.accountableOwnerId ||
		(item.accountableOwnerType !== "user" &&
			item.accountableOwnerType !== "tedi")
	)
		return;
	// Owner-only questions stay with the accountable person; anything else goes
	// to the named answerer, and to that person only when no answerer exists.
	const ownerOnly =
		requiresOwnerApproval(item) ||
		(typeof item.question === "string" &&
			ownerOnlyAskClass({ subject: item.question }) !== null);
	const target = ownerOnly
		? await workAccountableHuman(db, item)
		: ((await workAnswerer(db, item)) ??
			(await workAccountableHuman(db, item)));
	if (!target) return;
	return {
		statements: buildBlockInteraction(db, {
			orgId: input.orgId,
			id: crypto.randomUUID(),
			target,
			at: input.at,
			kind: "handoff",
			expiresAt: null,
			prompt: `The question on this Work expired unanswered (${input.interactionId}). Review the blocker and decide how this Work should proceed.`,
			fence: and(
				eq(items.orgId, input.orgId),
				eq(items.id, input.workItemId),
				eq(items.disposition, "accepted"),
				sql`${jsonRead(items.metadata, ["runBlock", "interactionId"])} = ${input.interactionId}
				AND ${jsonRead(items.metadata, ["runBlock", "version"], "number")} = ${items.version}`,
				input.fence,
			),
		}),
	};
}
