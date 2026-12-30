import { organizationMembers } from "../../schema-pg/tables/access";
import { externalAgentPrincipals } from "../../schema-pg/tables/external-agents";
import { users } from "../../schema-pg/tables/organizations";
import { tedis } from "../../schema-pg/tables/tedis";
import { workEvents, workItems } from "../../schema-pg/tables/work";
import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";
/**
 * Work Items — activity feed: the org-wide board event ledger joined to its
 * items, newest first.
 */

import {
	PersonalAgentContributionSchema,
	type PersonalAgentContribution,
} from "@tedix/api-contract/schemas/personal-agent-inbound";
import {
	and,
	asc,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	ne,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { createCommitResolver } from "../git-commit-aliases";
import { anyIds, jsonType } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import {
	DelegationFyiSchema,
	HIDDEN_WORK_FEED_EVENTS,
	TEDIS_FEED_ACTOR_TYPES,
	WORK_INSIGHT_METRICS,
	WorkActivitySourceRevisionSchema,
	type WorkActivitySourceRevision,
} from "@tedix/api-contract/schemas/work-activity";
import type { DelegationFyi } from "./delegation-autonomy";
import { personalWorkFeedPredicate } from "./personal-feed";
import type {
	WorkItemDisposition,
	WorkItemKind,
} from "../../schema/work-item-enums";

/**
 * How a Work Item reached a terminal state, when the event records it.
 *
 * Without this the feed cannot answer the question the provenance gate exists
 * to answer: was this item settled by a verified commit, closed by hand, or
 * waived through by a human override? The settled attempt and
 * the certification row's `mode` each knew part of the answer, but neither is
 * on the activity feed.
 */
export interface WorkActivitySettlement {
	mode: string;
	commitSha: string | null;
}

/** A recent board event (comment/heartbeat/block/done/…) for the activity feed. */
export interface WorkActivityRow {
	isReply?: boolean;
	delegationFyi?: DelegationFyi;
	id: string;
	workItemId: string;
	workItemTitle: string;
	workItemKind: WorkItemKind;
	workItemStatus: WorkItemDisposition;
	eventType: string;
	authorType: string;
	authorId: string | null;
	agentSession: string | null;
	agentHarness: string | null;
	settlement: WorkActivitySettlement | null;
	sourceRevision?: WorkActivitySourceRevision;
	personalAgentContribution?: PersonalAgentContribution;
	body: string;
	createdAt: string;
}

/** Read `metadata.settlement` without trusting its shape. */
function settlementFromMetadata(
	md: Record<string, unknown>,
): WorkActivitySettlement | null {
	const settlement = WorkAttemptSettlementSchema.safeParse(md.settlement).data;
	return settlement
		? {
				mode: settlement.mode,
				commitSha: workSettlementCommits(settlement)[0] ?? null,
			}
		: null;
}

const ObservedDeploymentSchema = WorkActivitySourceRevisionSchema.pick({
	commitSha: true,
	surface: true,
});

/**
 * The commit a deployment observer proved live for this Work Item. Only its own
 * events count: a commit on any other event says nothing about deployment.
 */
function observedDeployment(row: {
	eventType: string;
	authorType: string;
	authorId: string | null;
	metadata: Record<string, unknown> | null;
}) {
	if (
		row.eventType !== "work.went_live" ||
		row.authorType !== "system" ||
		row.authorId !== "ship"
	)
		return undefined;
	const observed = ObservedDeploymentSchema.safeParse(row.metadata).data;
	if (!observed) return undefined;
	const repository =
		WorkActivitySourceRevisionSchema.shape.repository.safeParse(
			row.metadata?.repository,
		).data;
	return { ...observed, repository: repository ?? null };
}

export interface ListWorkActivityParams {
	orgId: string;
	viewerUserId?: string;
	insights?: { from: string; until: string; actorId?: string };
	cursor?: { at: string; id: string };
	afterSequence?: number;
	workItemId?: string;
	projectId?: string;
	/** Current project links on a shared workspace, even if an item moved. */
	visibleProjectIds?: string[];
	/** Withholds this project's events, e.g. a private project the caller cannot see. */
	excludeProjectId?: string;
	objectiveId?: string;
	eventTypes?: string[];
	feedActor?: "tedis";
	limit?: number;
}

const ACTIVITY_DEFAULT_LIMIT = 100;
const ACTIVITY_MAX_LIMIT = 300;

/** How many matches a "which one?" question names. */
const INSIGHT_ACTOR_MATCH_LIMIT = 5;

/**
 * Resolve display text to the same principal IDs that Work writes to events.
 * An exact ID sorts first. More than one row means the name is ambiguous.
 */
export function findInsightActorMatches(
	db: DbQueryClient,
	orgId: string,
	actor: string,
	answeringTediId?: string | null,
	viewerUserId?: string,
) {
	const members = organizationMembers;
	const agents = externalAgentPrincipals;
	const matchesActor = (
		id: SQLWrapper,
		active: SQL,
		...aliases: SQLWrapper[]
	) =>
		or(
			sql`${id} = ${actor}`,
			and(
				active,
				or(
					...aliases.map(
						(name) => sql`lower(${name}) = ${actor.toLowerCase()}`,
					),
				),
			),
		);
	// Sign-in fills a missing name with the part of the address before the @.
	// That is not a name: cto@ must not answer for the CTO tedi.
	const realName = (name: SQLWrapper) =>
		sql`nullif(nullif(trim(${name}), ''), split_part(${members.email}, '@', 1))`;
	const memberName = sql`coalesce(${realName(members.name)}, ${realName(users.name)})`;
	const people = db
		.select({
			id: sql<string>`${members.userId}`.as("id"),
			name: sql<string>`coalesce(${memberName}, 'Unnamed member')`.as("name"),
			kind: sql<string>`'person'`.as("kind"),
		})
		.from(members)
		.leftJoin(users, eq(users.id, members.userId))
		.where(
			and(
				eq(members.organizationId, orgId),
				isNotNull(members.userId),
				matchesActor(
					members.userId,
					eq(members.status, "active"),
					memberName,
					sql`split_part(${memberName}, ' ', 1)`,
					members.email,
				),
			),
		);
	const tediName = sql`coalesce(${tedis.displayName}, ${tedis.name})`;
	const workers = db
		.select({
			id: tedis.id,
			name: sql<string>`${tediName}`.as("name"),
			kind: sql<string>`'tedi'`.as("kind"),
		})
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, orgId),
				or(
					eq(tedis.scope, "organization"),
					answeringTediId ? eq(tedis.id, answeringTediId) : undefined,
					viewerUserId ? eq(tedis.ownerUserId, viewerUserId) : undefined,
				),
				matchesActor(
					tedis.id,
					isNull(tedis.retiredAt),
					tedis.slug,
					tedis.name,
					tedis.displayName,
					sql`'@' || ${tedis.slug}`,
					sql`${tedis.slug} || ' tedi'`,
					sql`${tediName} || ' tedi'`,
				),
			),
		);
	const external = db
		.select({
			id: agents.id,
			name: sql<string>`${agents.displayName}`.as("name"),
			kind: sql<string>`'outside agent'`.as("kind"),
		})
		.from(agents)
		.where(
			and(
				eq(agents.organizationId, orgId),
				matchesActor(
					agents.id,
					eq(agents.status, "active"),
					agents.key,
					agents.displayName,
				),
			),
		);
	const matches = people.union(workers).union(external).as("actors");
	return db
		.select({ id: matches.id, name: matches.name, kind: matches.kind })
		.from(matches)
		.orderBy(desc(sql`${matches.id} = ${actor}`), matches.name, matches.id)
		.limit(INSIGHT_ACTOR_MATCH_LIMIT);
}

function activityScope(db: DbQueryClient, params: ListWorkActivityParams) {
	const conditions = [eq(workEvents.orgId, params.orgId)];
	if (params.viewerUserId) {
		const personal = personalWorkFeedPredicate(db, params.viewerUserId);
		// Reports count board metrics on any Work the reader may open. The
		// personal feed still controls private signals and other event types.
		conditions.push(
			(params.insights
				? or(
						anyIds(workEvents.eventType, Object.keys(WORK_INSIGHT_METRICS)),
						personal,
					)
				: personal)!,
		);
	}
	if (params.workItemId) {
		conditions.push(eq(workEvents.workItemId, params.workItemId));
	}
	// Seek within the scope's event index before joining current item details.
	if (params.projectId) {
		conditions.push(eq(workEvents.projectId, params.projectId));
	}
	if (params.visibleProjectIds)
		conditions.push(anyIds(workItems.projectId, params.visibleProjectIds));
	if (params.excludeProjectId) {
		conditions.push(
			or(
				isNull(workEvents.projectId),
				ne(workEvents.projectId, params.excludeProjectId),
			)!,
			or(
				isNull(workItems.projectId),
				ne(workItems.projectId, params.excludeProjectId),
			)!,
		);
	}
	if (params.objectiveId) {
		conditions.push(eq(workEvents.objectiveId, params.objectiveId));
	}
	if (params.insights) {
		const { from, until, actorId } = params.insights;
		conditions.push(
			sql`${workEvents.occurredAt} >= ${new Date(from).toISOString()} AND ${workEvents.occurredAt} < ${new Date(until).toISOString()}`,
		);
		if (actorId) conditions.push(eq(workEvents.actorId, actorId));
	}
	if (params.afterSequence !== undefined)
		conditions.push(gt(workEvents.sequence, params.afterSequence));
	if (params.eventTypes?.length) {
		// bound-params: API contract caps eventTypes at 50 values
		conditions.push(inArray(workEvents.eventType, params.eventTypes));
	}
	if (params.feedActor === "tedis") {
		// Home's notices have a system author but the feed attributes them to
		// the delegate. Match the same trusted payload shape as the projection.
		conditions.push(
			sql`${workEvents.eventType} !~ ${HIDDEN_WORK_FEED_EVENTS.source}`,
			or(
				anyIds(workEvents.actorType, TEDIS_FEED_ACTOR_TYPES),
				and(
					eq(workEvents.eventType, "delegation.fyi"),
					eq(workEvents.actorType, "system"),
					eq(workEvents.actorId, "home"),
					...Object.keys(DelegationFyiSchema.shape).map(
						(key) =>
							sql`${jsonType(workEvents.payload, ["delegationFyi", key])} = 'string'`,
					),
				),
			)!,
		);
	}
	return conditions;
}

const itemJoin = and(
	eq(workItems.id, workEvents.workItemId),
	eq(workItems.orgId, workEvents.orgId),
);

/** System and historical actors may exist only as literal IDs in visible events. */
export async function hasVisibleInsightActor(
	db: DbQueryClient,
	params: ListWorkActivityParams & {
		insights: { from: string; until: string; actorId: string };
	},
) {
	const [event] = await db
		.select({ id: workEvents.id })
		.from(workEvents)
		.innerJoin(workItems, itemJoin)
		.where(and(...activityScope(db, params)))
		.limit(1);
	return !!event;
}

function activityPageLimit(params: ListWorkActivityParams) {
	return Math.min(
		Math.max(1, params.limit ?? ACTIVITY_DEFAULT_LIMIT),
		ACTIVITY_MAX_LIMIT,
	);
}

export function buildWorkActivityPage(
	db: DbQueryClient,
	params: ListWorkActivityParams,
) {
	if (params.cursor && params.afterSequence !== undefined)
		throw new Error("cursor and afterSequence are mutually exclusive");
	const conditions = activityScope(db, params);
	if (params.cursor)
		conditions.push(
			sql`(${workEvents.occurredAt}, ${workEvents.id}) < (${params.cursor.at}, ${params.cursor.id})`,
		);
	return db
		.select({
			sequence: workEvents.sequence,
			id: workEvents.id,
			workItemId: workEvents.workItemId,
			workItemTitle: workItems.title,
			workItemKind: workItems.workKind,
			workItemStatus: workItems.disposition,
			eventType: workEvents.eventType,
			authorType: workEvents.actorType,
			authorId: workEvents.actorId,
			metadata: workEvents.payload,
			createdAt: workEvents.occurredAt,
		})
		.from(workEvents)
		.innerJoin(workItems, itemJoin)
		.where(and(...conditions))
		.orderBy(
			...(params.afterSequence !== undefined
				? [asc(workEvents.sequence)]
				: [desc(workEvents.occurredAt), desc(workEvents.id)]),
		)
		.limit(activityPageLimit(params) + 1);
}

export async function listWorkActivity(
	db: DbQueryClient,
	params: ListWorkActivityParams,
): Promise<{
	insightTotals?: { eventType: string; count: number }[];
	insights?: { eventType: string; bucket: number; count: number }[];
	events: WorkActivityRow[];
	truncated: boolean;
	nextCursor: { at: string; id: string } | null;
	nextSequence?: number;
}> {
	const pageRead = buildWorkActivityPage(db, params);
	// The evidence cursor narrows only the page. Totals share the complete visibility predicate.
	let insights;
	if (params.insights) {
		const { from, until } = params.insights;
		const start = Date.parse(from),
			end = Date.parse(until);
		const bucket =
			sql<number>`floor((extract(epoch from ${workEvents.occurredAt}::timestamptz)*1000 - ${start}::numeric)*12 / ${end - start}::numeric)::int`.as(
				"time_bucket",
			);
		insights = await db
			.select({
				eventType: workEvents.eventType,
				bucket,
				count: sql<number>`count(*)::int`.as("event_count"),
			})
			.from(workEvents)
			.innerJoin(workItems, itemJoin)
			.where(and(...activityScope(db, params)))
			.groupBy(workEvents.eventType, sql`time_bucket`)
			.orderBy(sql`time_bucket`, workEvents.eventType);
	}
	const rows = await pageRead;
	const cap = activityPageLimit(params);
	const page = rows.slice(0, cap);
	const resolver = createCommitResolver(db);
	await resolver.resolveMany(
		page.flatMap((row) => {
			const settled = settlementFromMetadata(row.metadata ?? {})?.commitSha;
			const live = observedDeployment(row)?.commitSha;
			return [settled, live].filter((sha) => sha != null);
		}),
	);
	const events: WorkActivityRow[] = await Promise.all(
		page.map(async (r) => {
			const md = (r.metadata ?? {}) as Record<string, unknown>;
			const contribution = PersonalAgentContributionSchema.safeParse(
				md.personalAgentContribution,
			);
			const trustedContribution =
				contribution.success &&
				r.eventType === "personal_agent.finding_received" &&
				r.authorType === "system" &&
				r.authorId === `personal-agent:${contribution.data.sourceAgentId}`
					? contribution.data
					: undefined;
			const fyi = DelegationFyiSchema.safeParse(md.delegationFyi);
			const trustedFyi =
				fyi.success &&
				r.eventType === "delegation.fyi" &&
				r.authorType === "system" &&
				r.authorId === "home"
					? fyi.data
					: undefined;
			const settlement = settlementFromMetadata(md);
			if (settlement?.commitSha)
				settlement.commitSha = await resolver.canonicalCommit(
					settlement.commitSha,
				);
			const live = observedDeployment(r);
			const liveCommit =
				live && (await resolver.canonicalCommit(live.commitSha));
			return {
				...(r.eventType === "comment" && md.activityKind === "reply"
					? { isReply: true }
					: {}),
				...(trustedFyi ? { delegationFyi: trustedFyi } : {}),
				id: r.id,
				workItemId: r.workItemId,
				workItemTitle: r.workItemTitle,
				workItemKind: r.workItemKind,
				workItemStatus: r.workItemStatus,
				eventType: r.eventType,
				authorType: r.authorType,
				authorId: r.authorId,
				agentSession:
					typeof md.agentSession === "string" ? md.agentSession : null,
				agentHarness:
					typeof md.agentHarness === "string" ? md.agentHarness : null,
				settlement,
				...(live && liveCommit
					? {
							sourceRevision: {
								...live,
								commitSha: liveCommit,
								url: live.repository
									? `https://github.com/${live.repository}/commit/${liveCommit}`
									: null,
							},
						}
					: {}),
				...(trustedContribution
					? { personalAgentContribution: trustedContribution }
					: {}),
				body: typeof md.summary === "string" ? md.summary : r.eventType,
				createdAt: r.createdAt,
			};
		}),
	);
	const last = events.at(-1);
	const totals = new Map<string, number>();
	if (insights) {
		for (const type of params.eventTypes ?? []) totals.set(type, 0);
		for (const { eventType, count } of insights)
			totals.set(eventType, (totals.get(eventType) ?? 0) + count);
	}
	return {
		...(insights
			? {
					insightTotals: Array.from(totals, ([eventType, count]) => ({
						eventType,
						count,
					})),
					insights,
				}
			: {}),
		events,
		truncated: rows.length > cap,
		nextCursor:
			params.afterSequence === undefined && rows.length > cap && last
				? { at: last.createdAt, id: last.id }
				: null,
		...(params.afterSequence !== undefined
			? {
					nextSequence: page.at(-1)?.sequence ?? params.afterSequence,
				}
			: {}),
	};
}
