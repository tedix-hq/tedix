import { and, asc, eq, or, sql, type SQLWrapper } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { organizations } from "../../schema/organizations";
import { workInteractions } from "../../schema/work-factory";
import { workItems } from "../../schema/work-items";

export const PROPOSAL_DIGEST_SCHEMA = "tedix.work-proposal-digest.v1";
export const PROPOSAL_TRIAGE_ACTOR = { type: "system", id: "tedix" } as const;
export const PROPOSAL_DIGEST_RETIREMENT_PREFIX = "proposal-digest-retired:";

export function isProposalDigest(db: DbQueryClient) {
	const cards = coreTable(db, workInteractions);
	return sql`(${cards.kind} = 'coordination'
		AND ${cards.creatorType} = ${PROPOSAL_TRIAGE_ACTOR.type}
		AND ${cards.creatorId} = ${PROPOSAL_TRIAGE_ACTOR.id}
		AND coalesce(${jsonRead(db, cards.metadata, ["schema"])}, '') = ${PROPOSAL_DIGEST_SCHEMA})`;
}

export function proposalDigestIncludes(
	db: DbQueryClient,
	key: "proposalVerdictIds" | "proposalWorkItemIds",
	id: SQLWrapper,
) {
	const cards = coreTable(db, workInteractions);
	const ids = jsonRead(db, cards.metadata, [key], "json");
	return coreStore(db) === "postgres"
		? sql`(${ids}) ? (${id})`
		: sql`EXISTS (SELECT 1 FROM json_each(${ids}) WHERE value = ${id})`;
}

function retireProposalDigests(db: DbQueryClient, now: string) {
	const cards = coreTable(db, workInteractions);
	return db.update(cards).set({
		status: "cancelled",
		cancelledAt: now,
		// Distinguish a rebuilt digest from one the recipient dismissed, without
		// changing immutable card content.
		resolutionFence: `${PROPOSAL_DIGEST_RETIREMENT_PREFIX}${crypto.randomUUID()}`,
		version: sql`${cards.version} + 1`,
	});
}

export function buildRetireDecidedProposalDigestsStatement(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		priorVerdictId: unknown;
		now: string;
	},
) {
	const cards = coreTable(db, workInteractions);
	const items = coreTable(db, workItems);
	return retireProposalDigests(db, p.now).where(
		and(
			eq(cards.orgId, p.orgId),
			eq(cards.status, "open"),
			isProposalDigest(db),
			or(
				eq(cards.workItemId, p.workItemId),
				proposalDigestIncludes(db, "proposalWorkItemIds", sql`${p.workItemId}`),
				typeof p.priorVerdictId === "string"
					? proposalDigestIncludes(
							db,
							"proposalVerdictIds",
							sql`${p.priorVerdictId}`,
						)
					: undefined,
			),
			sql`EXISTS (SELECT 1 FROM ${items} WHERE ${items.orgId} = ${p.orgId}
				AND ${items.id} = ${p.workItemId} AND ${items.disposition} <> 'proposed')`,
		),
	);
}

/** Rebuild legacy cards without member IDs and catch decisions that race delivery. */
export async function retireStaleProposalDigests(
	db: DbQueryClient,
	now: string,
) {
	const cards = coreTable(db, workInteractions);
	const items = coreTable(db, workItems);
	const orgs = coreTable(db, organizations);
	const ids = jsonRead(db, cards.metadata, ["proposalWorkItemIds"], "json");
	const members =
		coreStore(db) === "postgres"
			? sql`jsonb_array_elements_text(CASE WHEN jsonb_typeof(${ids}) = 'array' THEN ${ids} ELSE '[]'::jsonb END)`
			: sql`json_each(${ids})`;
	const stale = db
		.select({ id: cards.id })
		.from(orgs)
		.crossJoin(cards)
		.where(
			and(
				eq(cards.orgId, orgs.id),
				eq(cards.status, "open"),
				isProposalDigest(db),
				sql`(COALESCE(${jsonType(db, cards.metadata, ["proposalWorkItemIds"])}, '') <> 'array'
				OR EXISTS (SELECT 1 FROM ${members} AS member
					WHERE NOT EXISTS (SELECT 1 FROM ${items}
						WHERE ${items.orgId} = ${cards.orgId}
						AND ${items.id} = member.value AND ${items.disposition} = 'proposed')))`,
			),
		)
		.orderBy(asc(cards.createdAt), asc(cards.id))
		.limit(50);
	await retireProposalDigests(db, now).where(
		and(eq(cards.status, "open"), sql`${cards.id} IN ${stale}`),
	);
}
