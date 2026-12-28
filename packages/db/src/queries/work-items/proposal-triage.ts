import {
	type WorkProposalVerdict,
	WorkProposalVerdictSchema,
	type WorkProposalVerdictState,
} from "@tedix/api-contract/schemas/work-proposal-triage";
import {
	and,
	asc,
	desc,
	eq,
	exists,
	gte,
	inArray,
	lte,
	notExists,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { organizations } from "../../schema-pg/tables/access";
import {
	projects,
	workAttempts as attempts,
	workEvents as events,
	workItemRelations as edges,
	workItems as items,
} from "../../schema-pg/tables/work";
import { workInteractions as interactions } from "../../schema-pg/tables/work-interactions";
import { type WorkItem, workItemStoredColumns } from "../../schema/work-items";
import { lifecycleEventInsert } from "@tedix/db/queries/work-items/work-item-lifecycle-statements";
import {
	ACTIVE_ATTEMPT_STATES,
	selectedStoredColumns,
	type WorkActor,
	WorkFactoryError,
} from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";
import {
	isProposalDigest,
	PROPOSAL_DIGEST_RETIREMENT_PREFIX,
	PROPOSAL_TRIAGE_ACTOR,
} from "./proposal-digests";
import { inTriageQueue } from "./triage";

function proposalTriageEnabled(metadata: SQLWrapper) {
	return sql`${metadata} #> '{workProposalTriage,enabled}' IS DISTINCT FROM 'false'::jsonb`;
}

function organizationAllowsProposalTriage() {
	const { metadata } = organizations;
	return and(
		proposalTriageEnabled(metadata),
		sql`${metadata}->>'retiredAt' IS NULL`,
		sql`${metadata}->>'cancelledAt' IS NULL`,
	);
}

function currentWorkEvent() {
	return and(
		eq(events.orgId, items.orgId),
		eq(events.workItemId, items.id),
		sql`${events.payload}->'workItemVersion' = to_jsonb(${items.version})`,
	);
}

/** Platform-owned scan. Decisions and all supporting facts are scoped to each row's org. */
export async function listProposalsToJudge(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	// Include an unfiled scope for each organization alongside its projects.
	const scopes = db.$with("proposal_scopes").as(
		db
			.select({
				orgId: sql<string>`${organizations.id}`.as("scope_org_id"),
				projectId: sql<string | null>`null`.as("scope_project_id"),
			})
			.from(organizations)
			.unionAll(
				db
					.select({
						orgId: sql<string>`${projects.orgId}`.as("scope_org_id"),
						projectId: sql<string | null>`${projects.id}`.as(
							"scope_project_id",
						),
					})
					.from(projects)
					.where(proposalTriageEnabled(projects.metadata)),
			),
	);
	const rows = await db
		.with(scopes)
		.select(selectedStoredColumns(items, workItemStoredColumns))
		.from(scopes)
		.innerJoin(organizations, eq(organizations.id, scopes.orgId))
		.crossJoin(items)
		.where(
			and(
				inTriageQueue(db, now),
				eq(items.orgId, scopes.orgId),
				sql`${items.projectId} IS NOT DISTINCT FROM ${scopes.projectId}`,
				organizationAllowsProposalTriage(),
				notExists(
					db
						.select({ id: events.id })
						.from(events)
						.where(
							and(
								currentWorkEvent(),
								inArray(events.eventType, [
									"work.proposal_held",
									"work.proposal_reversed",
								]),
							),
						),
				),
			),
		)
		.orderBy(asc(items.updatedAt), asc(items.id))
		.limit(limit);
	return rows.map(normalizeWorkItemRow);
}

export async function listProposalComparisons(
	db: DbQueryClient,
	item: WorkItem,
	landedSince: string,
) {
	return db
		.select({
			id: items.id,
			title: items.title,
			description: items.description,
			disposition: items.disposition,
			workKind: items.workKind,
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, item.orgId),
				eq(items.projectId, item.projectId!),
				or(
					eq(items.disposition, "accepted"),
					and(
						eq(items.disposition, "completed"),
						gte(items.completedAt, landedSince),
					),
				),
			),
		)
		.orderBy(desc(items.updatedAt), asc(items.id))
		.limit(100);
}

export async function listProposalPrerequisites(
	db: DbQueryClient,
	item: WorkItem,
) {
	return db
		.select({ id: edges.fromWorkItemId })
		.from(edges)
		.where(
			and(
				eq(edges.orgId, item.orgId),
				eq(edges.toWorkItemId, item.id),
				eq(edges.relationType, "blocks"),
			),
		);
}

/** The owner's own labels are data for the next judgment, never policy or authority. */
export async function listProposalExamples(
	db: DbQueryClient,
	item: WorkItem,
	ownerId: string,
) {
	return db
		.select({
			title: items.title,
			workKind: items.workKind,
			eventType: events.eventType,
			reason: sql`${events.payload}->>'reason'`.as("example_reason"),
			reversedDecision:
				sql`${events.payload} #>> '{reversedVerdict,decision}'`.as(
					"example_reversed_decision",
				),
			triageExit: sql`${events.payload}->>'triageExit'`.as("example_exit"),
		})
		.from(events)
		.innerJoin(
			items,
			and(eq(items.id, events.workItemId), eq(items.orgId, events.orgId)),
		)
		.where(
			and(
				eq(events.orgId, item.orgId),
				eq(events.actorType, "user"),
				eq(events.actorId, ownerId),
				or(
					inArray(events.eventType, [
						"work.accepted",
						"work.proposal_reversed",
					]),
					and(
						eq(events.eventType, "work.cancelled"),
						sql`${events.payload}->>'triageExit' IN ('declined', 'duplicate')`,
					),
				),
			),
		)
		.orderBy(desc(events.occurredAt), desc(events.id))
		.limit(12);
}

export async function recordProposalHold(
	db: DbQueryClient,
	item: WorkItem,
	verdict: WorkProposalVerdict,
	now: string,
) {
	const version = item.version + 1;
	const [rows] = await db.batch([
		db
			.update(items)
			.set({
				version,
				updatedAt: now,
				metadata: { ...item.metadata, proposalDecisionId: verdict.id },
			})
			.where(
				and(
					eq(items.orgId, item.orgId),
					eq(items.id, item.id),
					eq(items.version, item.version),
					eq(items.disposition, "proposed"),
				),
			)
			.returning({ id: items.id }),
		lifecycleEventInsert(db, {
			orgId: item.orgId,
			workItemId: item.id,
			disposition: "proposed",
			expectedVersion: version,
			proposalDecisionId: verdict.id,
			eventType: "work.proposal_held",
			actor: PROPOSAL_TRIAGE_ACTOR,
			occurredAt: now,
			payload: { proposalVerdict: verdict },
		}),
	]);
	return rows.length > 0;
}

/** Find held proposals whose current verdict has never appeared in a digest. */
export async function listUndeliveredProposalHolds(
	db: DbQueryClient,
	now: string,
) {
	const verdictId = sql`${events.payload} #>> '{proposalVerdict,id}'::text[]`;
	const digestAfter = sql`${events.payload} #>> '{proposalVerdict,digestAfter}'::text[]`;
	const digestVerdicts = sql`${interactions.metadata} #> '{proposalVerdictIds}'::text[]`;
	const delivered = db
		.select({ id: interactions.id })
		.from(interactions)
		.where(
			and(
				eq(interactions.orgId, items.orgId),
				isProposalDigest(db),
				sql`coalesce(${interactions.resolutionFence}, '') NOT LIKE ${`${PROPOSAL_DIGEST_RETIREMENT_PREFIX}%`}`,
				sql`(${digestVerdicts}) IS NOT NULL`,
				sql`(${digestVerdicts}) ? (${verdictId})`,
			),
		);
	return db
		.select({
			id: items.id,
			orgId: items.orgId,
			projectId: items.projectId,
			title: items.title,
			ownerType: items.accountableOwnerType,
			ownerId: items.accountableOwnerId,
			proposalVerdict: sql`${events.payload}->'proposalVerdict'`.as(
				"proposal_verdict",
			),
		})
		.from(organizations)
		.crossJoin(events)
		.crossJoin(items)
		.where(
			and(
				eq(events.orgId, organizations.id),
				currentWorkEvent(),
				inTriageQueue(db, now),
				organizationAllowsProposalTriage(),
				// Match the partial due-date index even in a generic plan.
				sql`${events.eventType} = 'work.proposal_held'`,
				lte(digestAfter, now),
				sql`not exists (${delivered.getSQL()} offset 0)`,
			),
		)
		.orderBy(asc(digestAfter), asc(events.workItemId))
		.limit(50);
}

/** Events that decide a proposal, whoever records them. */
const PROPOSAL_DECISION_EVENT_TYPES = [
	"work.accepted",
	"work.cancelled",
	"work.proposal_held",
	"work.proposal_reversed",
];

/** Disposition each automatic decision leaves; accepted Work may since have completed. */
const VERDICT_DISPOSITIONS: Record<
	WorkProposalVerdict["decision"],
	readonly WorkItem["disposition"][]
> = {
	accept: ["accepted", "completed"],
	decline: ["cancelled"],
	duplicate: ["cancelled"],
	hold: ["proposed"],
};

/**
 * The proposal verdict to show for Work and whether its owner may reverse it.
 * Reads every proposal decision, so a long event history cannot hide a later
 * reversal or a person's accept or cancel. Only Tedix's own newest decision,
 * with the disposition it left and no active Attempt, is reversible. The Work
 * page and `reverseProposalVerdict` both use this.
 */
export async function readProposalVerdictState(
	db: DbQueryClient,
	item: WorkItem,
): Promise<WorkProposalVerdictState | null> {
	const [decisions, active] = await Promise.all([
		db
			.select({
				eventType: events.eventType,
				actorType: events.actorType,
				actorId: events.actorId,
				proposalVerdict: sql`${events.payload}->'proposalVerdict'`.as(
					"proposal_verdict",
				),
				reversedVerdict: sql`${events.payload}->'reversedVerdict'`.as(
					"reversed_verdict",
				),
				reason: sql`${events.payload}->'reason'`.as("reason"),
			})
			.from(events)
			.where(
				and(
					eq(events.orgId, item.orgId),
					eq(events.workItemId, item.id),
					inArray(events.eventType, PROPOSAL_DECISION_EVENT_TYPES),
				),
			)
			.orderBy(asc(events.sequence)),
		db
			.select({ attemptId: attempts.id })
			.from(attempts)
			.where(
				and(
					eq(attempts.orgId, item.orgId),
					eq(attempts.workItemId, item.id),
					inArray(attempts.runtimeState, [...ACTIVE_ATTEMPT_STATES]),
				),
			)
			.limit(1),
	]);
	const automatic = (event: (typeof decisions)[number]) =>
		event.actorType === PROPOSAL_TRIAGE_ACTOR.type &&
		event.actorId === PROPOSAL_TRIAGE_ACTOR.id &&
		event.eventType !== "work.proposal_reversed"
			? WorkProposalVerdictSchema.safeParse(event.proposalVerdict).data
			: undefined;
	const reversed = (event: (typeof decisions)[number]) =>
		event.eventType === "work.proposal_reversed"
			? WorkProposalVerdictSchema.safeParse(event.reversedVerdict).data
			: undefined;
	const shown = decisions
		.filter((event) => automatic(event) || reversed(event))
		.at(-1);
	if (!shown) return null;
	const verdict = automatic(shown);
	const base = { workItemVersion: item.version };
	if (!verdict) {
		const reason = shown.reason;
		return {
			...base,
			status: "reversed",
			verdict: reversed(shown)!,
			ownerReason: typeof reason === "string" ? reason : null,
			reversible: false,
		};
	}
	const status = decisions.at(-1) === shown ? "current" : "superseded";
	return {
		...base,
		status,
		verdict,
		ownerReason: null,
		reversible:
			status === "current" &&
			VERDICT_DISPOSITIONS[verdict.decision].includes(item.disposition) &&
			active.length === 0,
	};
}

/**
 * Record the owner's correction of the current automatic verdict. Unfinished Work
 * returns to human triage; completed Work keeps its result and only gains the
 * correction. Attempt history is preserved, and an active Attempt blocks it.
 */
export async function reverseProposalVerdict(
	db: DbQueryClient,
	item: WorkItem,
	p: {
		actor: WorkActor;
		expectedVersion: number;
		reason: string;
		now: string;
	},
) {
	const state = await readProposalVerdictState(db, item);
	const verdict = state?.reversible ? state.verdict : undefined;
	if (!verdict || item.version !== p.expectedVersion)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work no longer has the expected Tedix proposal verdict",
		);
	const keepsResult = item.disposition === "completed";
	const version = p.expectedVersion + 1;
	const id = crypto.randomUUID();
	const [rows] = await db.batch([
		db
			.update(items)
			.set({
				...(keepsResult
					? {}
					: {
							disposition: "proposed" as const,
							acceptedAt: null,
							cancelledAt: null,
							dispatchState: null,
						}),
				updatedAt: p.now,
				version,
				metadata: { ...item.metadata, proposalDecisionId: id },
			})
			.where(
				and(
					eq(items.orgId, item.orgId),
					eq(items.id, item.id),
					eq(items.version, p.expectedVersion),
					eq(items.disposition, item.disposition),
					notExists(
						db
							.select({ id: attempts.id })
							.from(attempts)
							.where(
								and(
									eq(attempts.orgId, item.orgId),
									eq(attempts.workItemId, item.id),
									inArray(attempts.runtimeState, [...ACTIVE_ATTEMPT_STATES]),
								),
							),
					),
				),
			)
			.returning(selectedStoredColumns(items, workItemStoredColumns)),
		lifecycleEventInsert(db, {
			orgId: item.orgId,
			workItemId: item.id,
			disposition: keepsResult ? "completed" : "proposed",
			expectedVersion: version,
			proposalDecisionId: id,
			eventType: "work.proposal_reversed",
			actor: p.actor,
			occurredAt: p.now,
			payload: { reversedVerdict: verdict, reason: p.reason },
		}),
		db.delete(edges).where(
			and(
				eq(edges.orgId, item.orgId),
				eq(edges.fromWorkItemId, item.id),
				eq(edges.toWorkItemId, verdict.duplicateOfWorkItemId ?? ""),
				eq(edges.relationType, "duplicates"),
				exists(
					db
						.select({ id: items.id })
						.from(items)
						.where(
							and(
								eq(items.orgId, item.orgId),
								eq(items.id, item.id),
								eq(items.version, version),
								sql`${items.metadata}->>'proposalDecisionId' = ${id}`,
							),
						),
				),
			),
		),
	]);
	if (!rows[0])
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed or an Attempt is still running",
		);
	return normalizeWorkItemRow(rows[0]);
}
