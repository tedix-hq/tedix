import {
	DecisionEnvelopeSchema,
	type DecisionEnvelope,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { needsDecisionSources } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import {
	fitInteractionText,
	WORK_INTERACTION_PROMPT_MAX,
} from "@tedix/api-contract/utils/work-interaction-text";
import { and, eq, isNull, or, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { jsonParameter, jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { workItemRelations, workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { toJsonRecord } from "../../utils/json";
import { closedRequestNote } from "./closed-work-requests";
import { RUN_REQUEST_REFUSED } from "./run-block-answers";
import { workAccountableHuman } from "./run-block-waits";

export const ENDED_PREREQUISITE_SOURCE = "prerequisite-ended";

/**
 * Accepted Work behind a prerequisite that was cancelled, or whose request for
 * help was refused, asks its owner once: close it, or change it. So does each
 * task of a refused shared question. Until then no run starts. Nothing is cancelled without that answer. The hold is on this
 * version of the Work, so any change to it lets it run again.
 */
export async function askAboutEndedPrerequisites(
	db: DbQueryClient,
	orgId: string,
	at: string,
	{
		deadlineMs = Infinity,
		workItemId,
	}: { deadlineMs?: number; workItemId?: string } = {},
) {
	const behind = alias(workItems, "behind");
	const first = alias(workItems, "prerequisite");
	const edge = workItemRelations;
	const refused = sql`(${first.disposition} = 'accepted'
		AND ${jsonRead(first.metadata, ["runBlock", "version"], "number")} = ${first.version}
		AND starts_with(${jsonRead(first.metadata, ["runBlock", "detail"])}, ${RUN_REQUEST_REFUSED}))`;
	const task = {
		id: behind.id,
		title: behind.title,
		version: behind.version,
		accountableOwnerType: behind.accountableOwnerType,
		accountableOwnerId: behind.accountableOwnerId,
		stewardType: behind.stewardType,
		stewardId: behind.stewardId,
	};
	const open = [
		eq(behind.disposition, "accepted"),
		isNull(behind.handedInAt),
		isNull(behind.reviewOfWorkItemId),
	];
	// One open question per task, and one ever per ended prerequisite.
	const unasked = (
		prerequisiteId: SQLWrapper,
	) => sql`NOT EXISTS (SELECT 1 FROM ${workInteractions} asked
		WHERE asked.org_id = ${orgId} AND asked.work_item_id = ${behind.id}
		AND ${jsonRead(sql`asked.metadata`, ["source"])} = ${ENDED_PREREQUISITE_SOURCE}
		AND (asked.status = 'open' OR ${jsonRead(sql`asked.metadata`, ["prerequisiteId"])} = ${prerequisiteId}))`;
	const edges = await db
		.select({
			...task,
			prerequisiteId: sql<string>`${first.id}`.as("prerequisite_id"),
			prerequisiteTitle: sql<string>`${first.title}`.as("prerequisite_title"),
			prerequisiteDisposition: sql<string>`${first.disposition}`.as(
				"prerequisite_disposition",
			),
			prerequisiteDetail: sql<string | null>`${jsonRead(first.metadata, [
				"runBlock",
				"detail",
			])}`.as("prerequisite_detail"),
		})
		.from(edge)
		.innerJoin(
			first,
			and(eq(first.orgId, edge.orgId), eq(first.id, edge.fromWorkItemId)),
		)
		.innerJoin(
			behind,
			and(eq(behind.orgId, edge.orgId), eq(behind.id, edge.toWorkItemId)),
		)
		.where(
			and(
				eq(edge.orgId, orgId),
				eq(edge.relationType, "blocks"),
				workItemId
					? or(eq(first.id, workItemId), eq(behind.id, workItemId))
					: undefined,
				...open,
				isNull(first.reviewOfWorkItemId),
				sql`(${first.disposition} = 'cancelled' OR ${refused})`,
				unasked(first.id),
			),
		)
		.orderBy(behind.id, first.id)
		.limit(50);
	const block = (name: string, kind: "text" | "number" = "text") =>
		jsonRead(behind.metadata, ["runBlock", name], kind);
	const shared = await db
		.select({
			...task,
			prerequisiteId: sql<string>`${block("interactionId")}`.as(
				"prerequisite_id",
			),
			prerequisiteTitle: sql<string>`${block("capability")}`.as(
				"prerequisite_title",
			),
			prerequisiteDisposition: sql<string>`'refused'`.as(
				"prerequisite_disposition",
			),
			prerequisiteDetail: sql<string | null>`${block("detail")}`.as(
				"prerequisite_detail",
			),
		})
		.from(behind)
		.where(
			and(
				eq(behind.orgId, orgId),
				workItemId ? eq(behind.id, workItemId) : undefined,
				...open,
				sql`${block("shared")} IS NOT NULL AND ${block("version", "number")} = ${behind.version}
					AND starts_with(${block("detail")}, ${RUN_REQUEST_REFUSED})`,
				unasked(sql`${block("interactionId")}`),
			),
		)
		.orderBy(behind.id)
		.limit(50);
	let asked = 0;
	const seen = new Set<string>();
	for (const row of [...edges, ...shared]) {
		if (Date.now() >= deadlineMs) break;
		if (seen.has(row.id)) continue;
		seen.add(row.id);
		const owner = await workAccountableHuman(db, { orgId, ...row });
		if (!owner) continue;
		const card = closeOrChangeCard({
			...row,
			named: edges.includes(row),
		});
		const id = crypto.randomUUID();
		const unchanged = and(
			eq(workItems.orgId, orgId),
			eq(workItems.id, row.id),
			eq(workItems.version, row.version),
			eq(workItems.disposition, "accepted"),
		);
		// The task's earlier request for help is superseded by this question.
		const earlier = await db
			.select({
				id: workInteractions.id,
				orgId: workInteractions.orgId,
				workItemId: workInteractions.workItemId,
				subject: workInteractions.subject,
			})
			.from(workInteractions)
			.where(
				and(
					eq(workInteractions.orgId, orgId),
					eq(workInteractions.workItemId, row.id),
					eq(workInteractions.status, "open"),
					eq(workInteractions.creatorType, "system"),
					eq(workInteractions.source, "work-run-block"),
					sql`${jsonRead(workInteractions.metadata, ["capability"])} IS NULL`,
				),
			);
		const [inserted] = await db.batch([
			db
				.insert(workInteractions)
				.select(
					db
						.select({
							id: sql<string>`${id}`.as("id"),
							orgId: workItems.orgId,
							workItemId: workItems.id,
							projectId: workItems.projectId,
							kind: sql<string>`'question'`.as("kind"),
							subject: sql<string>`${card.subject}`.as("subject"),
							prompt: sql<string>`${card.prompt}`.as("prompt"),
							creatorType: sql<string>`'system'`.as("creator_type"),
							creatorId: sql<string>`'tedix'`.as("creator_id"),
							targetType: sql<string>`${owner.type}`.as("target_type"),
							targetId: sql<string>`${owner.id}`.as("target_id"),
							createdAt: sql<string>`${at}`.as("created_at"),
							metadata:
								sql`${jsonParameter({ source: ENDED_PREREQUISITE_SOURCE, prerequisiteId: row.prerequisiteId, decisionDeck: toJsonRecord(card.decision) })}`.as(
									"metadata",
								),
						})
						.from(workItems)
						.where(unchanged),
				)
				.returning({ id: workInteractions.id }),
			db
				.update(workItems)
				.set({
					metadata: jsonWrite(workItems.metadata, ["runBlock"], {
						kind: "prerequisite",
						workItemId: row.prerequisiteId,
						interactionId: id,
						version: row.version,
						detail: card.detail,
					}),
				})
				.where(unchanged),
			...earlier.flatMap((request) => {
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
								eq(workInteractions.id, request.id),
								eq(workInteractions.status, "open"),
							),
						),
					closedRequestNote(db, {
						row: request,
						reason: card.detail,
						metadata: { cause: "prerequisite_ended", answered: false },
						now: at,
						closed: eq(workInteractions.resolutionFence, fence),
					}),
				];
			}),
		]);
		if (inserted.length) {
			asked++;
			announceCommittedWorkItemChange(orgId, row.id);
		}
	}
	return asked;
}

function closeOrChangeCard(row: {
	id: string;
	title: string;
	version: number;
	prerequisiteId: string;
	prerequisiteTitle: string;
	prerequisiteDisposition: string;
	prerequisiteDetail: string | null;
	/** The prerequisite is a Work Item, so its id helps to find it. */
	named: boolean;
}): {
	subject: string;
	prompt: string;
	detail: string;
	decision: DecisionEnvelope;
} {
	const ended =
		row.prerequisiteDisposition === "cancelled" ? "cancelled" : "refused";
	const named = (title: string, prerequisite: string, reason = true) => {
		const subject = `Close or change ${title}?`;
		const detail = `Waiting for its owner to close or change this task: its prerequisite ${prerequisite} was ${ended}`;
		const why =
			reason && ended === "refused" && row.prerequisiteDetail
				? `\n\n${row.prerequisiteDetail}`
				: "";
		return {
			subject,
			detail,
			prompt: `This task cannot go on as written: its prerequisite ${prerequisite} was ${ended}.${why}\n\nTedix has closed nothing. Close the task, or change it so that it no longer needs the prerequisite.`,
		};
	};
	const ref = row.named ? ` (${row.prerequisiteId.slice(0, 8)})` : "";
	let text = named(
		`“${row.title.slice(0, 250)}”`,
		`“${row.prerequisiteTitle.slice(0, 250)}”${ref}`,
	);
	// Words that read like an irreversible action would withdraw the card, so the
	// titles and the refusal stay on their own Work and the card names ids.
	if (needsDecisionSources(`${text.subject}\n${text.prompt}`))
		text = named(
			`task ${row.id.slice(0, 8)}`,
			row.prerequisiteId.slice(0, 8),
			false,
		);
	const prompt = fitInteractionText(
		text.prompt,
		WORK_INTERACTION_PROMPT_MAX,
		" …",
	);
	const decision = DecisionEnvelopeSchema.parse({
		version: 1,
		kind: "decision",
		classId: ENDED_PREREQUISITE_SOURCE,
		proposal: text.subject.slice(0, 500),
		whyNow: prompt.slice(0, 2000),
		recommendation: "Close it if it only made sense with the prerequisite.",
		reversibility: "two_way",
		tasteOrStrategy: true,
		blastRadius: "Only this task.",
		confidence: null,
		costOfWaiting: "The task stays open and no run starts.",
		reasoning: "Tedix never closes a task by itself.",
		options: [
			{
				id: "close",
				label: "Close it",
				intent: "reject",
				consequence: "Cancels this task.",
				cost: "The work is not done. An owner can reopen it.",
				effect: {
					kind: "cancel_work",
					workItemId: row.id,
					workVersion: row.version,
				},
			},
			{
				id: "rewrite",
				label: "Change it",
				intent: "approve",
				consequence: "The task stays on hold until you edit it.",
				cost: "Open the task and rewrite what it needs.",
			},
		],
	});
	return {
		subject: text.subject,
		prompt,
		detail: text.detail,
		decision,
	};
}
