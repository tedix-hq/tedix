import { needsDecisionSources } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	fitInteractionText,
	WORK_INTERACTION_PROMPT_MAX,
} from "@tedix/api-contract/utils/work-interaction-text";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { missingKey } from "./check-suppliers";
import { closedRequestNote } from "./closed-work-requests";
import { buildBlockInteraction } from "./run-block-statements";

const field = (name: string, kind: "text" | "number" = "text") =>
	jsonRead(workItems.metadata, ["runBlock", name], kind);

/**
 * Tasks and Checks that wait for the same missing capability, and would each
 * ask the same recipient, ask one question that lists them. Accepting it
 * restarts all of them. A later task that joins replaces the question with one
 * that lists every task still waiting.
 */
export async function groupSharedWaits(
	db: DbQueryClient,
	orgId: string,
	at: string,
	{ deadlineMs = Infinity }: { deadlineMs?: number } = {},
) {
	const rows = await db
		.select({
			id: workItems.id,
			title: workItems.title,
			version: workItems.version,
			metadata: workItems.metadata,
			requestId: sql<string>`${workInteractions.id}`.as("request_id"),
			requestStatus: sql<string>`${workInteractions.status}`.as(
				"request_status",
			),
			requestSubject: sql<string>`${workInteractions.subject}`.as(
				"request_subject",
			),
			requestWorkId: sql<string>`${workInteractions.workItemId}`.as(
				"request_work_id",
			),
			requestShared: sql<boolean>`${jsonRead(
				workInteractions.metadata,
				["shared"],
				"boolean",
			)} IS TRUE`.as("request_shared"),
			targetType: sql<
				"user" | "tedi" | "external_agent"
			>`${workInteractions.targetType}`.as("target_type"),
			targetId: sql<string>`${workInteractions.targetId}`.as("target_id"),
		})
		.from(workItems)
		.innerJoin(
			workInteractions,
			and(
				eq(workInteractions.orgId, workItems.orgId),
				sql`${workInteractions.id} = ${field("interactionId")}`,
			),
		)
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.disposition, "accepted"),
				sql`${field("version", "number")} = ${workItems.version}`,
				sql`${field("capability")} IS NOT NULL`,
				sql`(${field("kind")} = 'capability' OR (${field("kind")} = 'person'
					AND ${jsonRead(workItems.metadata, ["reviewStep"])} = 'check'))`,
				// An answered question is settled; a closed one left its tasks behind.
				inArray(workInteractions.status, ["open", "cancelled", "expired"]),
				eq(workInteractions.creatorType, "system"),
				eq(workInteractions.source, "work-run-block"),
			),
		)
		.orderBy(asc(workItems.createdAt), asc(workItems.id))
		.limit(200);
	type Row = (typeof rows)[number];
	const groups = new Map<string, Row[]>();
	for (const row of rows) {
		const block = row.metadata?.runBlock;
		if (!isRecord(block) || typeof block.capability !== "string") continue;
		// A question on the Work that provides the capability already groups it.
		if (block.capabilityWorkItemId && !row.requestShared) continue;
		const key = JSON.stringify([
			missingKey(block.capability),
			row.targetType,
			row.targetId,
		]);
		groups.set(key, [...(groups.get(key) ?? []), row]);
	}
	let grouped = 0;
	for (const members of groups.values()) {
		if (Date.now() >= deadlineMs) break;
		const waiting = members.filter(
			(row) => !row.requestShared || row.requestStatus !== "open",
		);
		const orphaned = waiting.some((row) => row.requestShared);
		if (!waiting.length || (members.length < 2 && !orphaned)) continue;
		const anchor = members[0]!;
		const block = anchor.metadata!.runBlock as { capability: string };
		const capability = block.capability;
		const id = crypto.randomUUID();
		const { subject, prompt } = sharedQuestion(capability, members);
		const detail = `Waiting for ${capability}, asked once for ${members.length} tasks on Work ${anchor.id}`;
		const open = new Map(
			members
				.filter((row) => row.requestStatus === "open")
				.map((row) => [row.requestId, row]),
		);
		const moved = await db.batch([
			...members.map((row) =>
				db
					.update(workItems)
					.set({
						metadata: sql`jsonb_set(${workItems.metadata}, '{runBlock}', (${workItems.metadata}->'runBlock') || jsonb_build_object(
							'interactionId', ${id}::text, 'capabilityWorkItemId', ${anchor.id}::text,
							'shared', true, 'detail', ${detail}::text${
								anchor.targetType === "tedi"
									? sql`, 'helpDelivery', 'pending'`
									: sql``
							}))`,
					})
					.where(
						and(
							eq(workItems.orgId, orgId),
							eq(workItems.id, row.id),
							eq(workItems.version, row.version),
							sql`${field("interactionId")} = ${row.requestId}`,
						),
					)
					.returning({ id: workItems.id }),
			),
			...[...open.values()].flatMap((row) => {
				const fence = crypto.randomUUID();
				return [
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
								eq(workInteractions.status, "open"),
							),
						),
					closedRequestNote(db, {
						row: {
							id: row.requestId,
							orgId,
							workItemId: row.requestWorkId,
							subject: row.requestSubject,
						},
						reason: `Nobody answered it. ${detail}.`,
						metadata: { cause: "capability_grouped", answered: false },
						now: at,
						closed: eq(workInteractions.resolutionFence, fence),
					}),
				];
			}),
			...buildBlockInteraction(db, {
				orgId,
				id,
				target: { type: anchor.targetType, id: anchor.targetId },
				subject,
				prompt,
				at,
				kind: "handoff",
				expiresAt: null,
				capability,
				metadata: { shared: true },
				fence: and(
					eq(workItems.orgId, orgId),
					eq(workItems.id, anchor.id),
					sql`${field("interactionId")} = ${id}`,
				),
			}),
		] as never);
		for (const [index, row] of members.entries())
			if ((moved[index] as unknown[] | undefined)?.length) {
				grouped++;
				announceCommittedWorkItemChange(orgId, row.id);
			}
	}
	return grouped;
}

function sharedQuestion(
	capability: string,
	members: readonly { id: string; title: string }[],
) {
	const subject = `${members.length} tasks wait for ${capability}`.slice(
		0,
		500,
	);
	const write = (titles: boolean) =>
		`These tasks cannot run because ${capability} is missing:\n\n${members
			.map((row) =>
				titles && !needsDecisionSources(row.title)
					? `- ${row.title.slice(0, 200)} (${row.id.slice(0, 8)})`
					: `- Work ${row.id}`,
			)
			.join(
				"\n",
			)}\n\nAccept once ${capability} is available and all of them run again. Decline if it will not be provided; the owner of each task is then asked to close or change it.`;
	const titled = write(true);
	return {
		subject,
		prompt: fitInteractionText(
			// A title that reads like an irreversible action would withdraw the card.
			needsDecisionSources(`${subject}\n${titled}`) ? write(false) : titled,
			WORK_INTERACTION_PROMPT_MAX,
			" …",
		),
	};
}
