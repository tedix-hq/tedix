import { anyIds, jsonParameter } from "../../core-store/pg-sql";
import {
	workInteractionResponses,
	workInteractions,
	workItemComments,
	workItems,
} from "../../schema-pg/core";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { type WorkInteraction } from "../../schema/work-interactions";
import { batchNonEmpty } from "../../utils/batch";
import type { WorkDueRow } from "../work-due";
import { interactionColumns } from "./interaction-store";
import { checkPrerequisiteSubject } from "./run-block";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	DEFAULT_DECK_ROUTING,
	DecisionEnvelopeSchema,
	matchesDeckClass,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { credentialCard } from "@tedix/api-contract/utils/card-secrets";
import { humanReservedActionClasses } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import {
	humanOnlyAskReasons,
	ownerOnlyAskClass,
} from "@tedix/api-contract/utils/human-only-ask";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, type SQL, sql } from "drizzle-orm";

const criticalQuestionPatterns =
	DEFAULT_DECK_ROUTING.criticalQuestionPatterns.map(
		(pattern) => new RegExp(pattern, "i"),
	);

/** The request itself declares an effect or owner-only class, even malformed. */
export function declaresProtection(row: WorkInteraction) {
	const m = row.metadata;
	const d = DecisionEnvelopeSchema.safeParse(m.decisionDeck);
	const classId = String(
		(m.decisionDeck as Record<string, JsonValue> | undefined)?.classId ?? "",
	);
	return (
		Boolean(m.protected) ||
		Boolean(m.secureAction) ||
		m.schema === "tedix.outbound.v1" ||
		m.approvalOperation !== undefined ||
		Boolean(m.localImport) ||
		["high", "critical"].includes(String(m.riskLevel)) ||
		(m.protectedEffects !== undefined &&
			(!Array.isArray(m.protectedEffects) || m.protectedEffects.length > 0)) ||
		(m.decisionDeck !== undefined &&
			(!d.success ||
				d.data.protectedEffects.length > 0 ||
				["approval", "outbound"].includes(d.data.kind))) ||
		matchesDeckClass(classId, DEFAULT_DECK_ROUTING.criticalClasses)
	);
}

/** Effects and owner-only topics remain human decisions, including malformed declarations. */
export function protectedExpiryRequest(row: WorkInteraction) {
	const text = `${row.subject}\n${row.prompt}`;
	return (
		declaresProtection(row) ||
		criticalQuestionPatterns.some((pattern) => pattern.test(text)) ||
		humanReservedActionClasses(text).length > 0 ||
		humanOnlyAskReasons(row.subject).length > 0 ||
		credentialCard(text, row.metadata)
	);
}

/**
 * Whether a request on completed or cancelled Work still needs its answer:
 * money, legal, credentials or a production change is decided on its own
 * terms. A runner's blocker only asked how that Work could go on, so its
 * wording ("signed-in session", "publish receipt") does not keep it open;
 * only a question the gate sent to the owner is read for such a decision.
 */
export function outlivesClosedWork(row: WorkInteraction) {
	if (declaresProtection(row)) return true;
	const m = row.metadata;
	if (
		row.creatorType === "system" &&
		row.creatorId === "tedix" &&
		m.source === "work-run-block"
	) {
		const answerer = isRecord(m.triage) ? m.triage.answerer : undefined;
		return (
			row.kind === "question" &&
			row.subject !== checkPrerequisiteSubject &&
			m.checkPrerequisite !== true &&
			answerer !== "delegate" &&
			answerer !== "steward" &&
			ownerOnlyAskClass({ subject: row.prompt }) !== null
		);
	}
	// Set by the server only after it found no owner-only class in the request.
	if (typeof m.leadQuestionOwner === "string") return false;
	return protectedExpiryRequest(row);
}

export const requestReplied = sql<boolean>`EXISTS (SELECT 1 FROM ${workInteractionResponses} WHERE ${workInteractionResponses.orgId}=${workInteractions.orgId} AND ${workInteractionResponses.interactionId}=${workInteractions.id})`;

export const closedWorkReason = (replied: boolean) =>
	`Its Work is completed or cancelled. ${replied ? "It had replies but no final answer." : "Nobody answered it."}`;

/** Record on the Work why a request closed; written only when `closed` holds. */
export function closedRequestNote(
	db: DbQueryClient,
	p: {
		row: Pick<WorkInteraction, "id" | "orgId" | "workItemId" | "subject">;
		reason: string;
		metadata: Record<string, JsonValue>;
		now: string;
		closed: SQL | undefined;
	},
) {
	return db.insert(workItemComments).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("id"),
				workItemId: sql<string>`${p.row.workItemId}`.as("workItemId"),
				orgId: sql<string>`${p.row.orgId}`.as("orgId"),
				authorType: sql<string>`'system'`.as("authorType"),
				authorId: sql<string>`'tedix'`.as("authorId"),
				body: sql<string>`${`Closed obsolete request: ${p.row.subject}. ${p.reason}`}`.as(
					"body",
				),
				metadata:
					sql<string>`${jsonParameter({ source: "interaction-expiry", requestId: p.row.id, ...p.metadata })}`.as(
						"metadata",
					),
				createdAt: sql<string>`${p.now}`.as("createdAt"),
			})
			.from(workInteractions)
			.where(
				and(
					eq(workInteractions.orgId, p.row.orgId),
					eq(workInteractions.id, p.row.id),
					p.closed,
				),
			),
	);
}

/** A captured agent turn is private to its session; its subject stays off the Work. */
export const notesClosedRequest = (row: WorkInteraction) =>
	Boolean(row.workItemId) &&
	row.metadata.schema !== "tedix.decision-capture.v1";

/**
 * Expire the open requests of Work that just closed. A request is expired, not
 * answered or cancelled: nobody decided it. A due date or snooze set while the
 * Work was open no longer holds it. Status updates keep their own window.
 */
export async function closeRequestsOfClosedWork(
	db: DbQueryClient,
	due: Pick<WorkDueRow, "orgId" | "objectId">[],
	now: string,
) {
	const workByOrg = new Map<string, string[]>();
	for (const { orgId, objectId } of due)
		workByOrg.set(orgId, [...(workByOrg.get(orgId) ?? []), objectId]);
	let closed = 0;
	let kept = 0;
	for (const [orgId, workIds] of workByOrg) {
		const open = and(
			eq(workInteractions.orgId, orgId),
			anyIds(workInteractions.workItemId, workIds),
			eq(workInteractions.status, "open"),
			sql`${workInteractions.kind} IN ('question','input','handoff')`,
			sql`EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.orgId}=${workInteractions.orgId} AND ${workItems.id}=${workInteractions.workItemId} AND ${workItems.disposition} IN ('completed','cancelled'))`,
		);
		const rows = await db
			.select({
				...interactionColumns(db),
				replied: requestReplied.as("request_replied"),
			})
			.from(workInteractions)
			.where(open);
		const statements: BatchItem<"sqlite">[] = [];
		const updates: number[] = [];
		for (const row of rows) {
			if (outlivesClosedWork(row)) {
				kept++;
				continue;
			}
			const fence = crypto.randomUUID();
			updates.push(statements.length);
			statements.push(
				db
					.update(workInteractions)
					.set({
						status: "expired",
						expiredAt: now,
						resolutionFence: fence,
						version: sql`${workInteractions.version}+1`,
					})
					.where(
						and(
							open,
							eq(workInteractions.id, row.id),
							eq(workInteractions.version, row.version),
						),
					)
					.returning({ workItemId: workInteractions.workItemId }),
			);
			if (notesClosedRequest(row))
				statements.push(
					closedRequestNote(db, {
						row,
						reason: closedWorkReason(row.replied),
						metadata: { cause: "work_closed", answered: false },
						now,
						closed: eq(workInteractions.resolutionFence, fence),
					}),
				);
		}
		if (!statements.length) continue;
		const results = (await db.batch(batchNonEmpty(statements))) as unknown[];
		const changed = updates.flatMap(
			(index) => results[index] as { workItemId: string }[],
		);
		closed += changed.length;
		for (const id of new Set(changed.map((row) => row.workItemId)))
			announceCommittedWorkItemChange(orgId, id);
	}
	return { closed, kept };
}
