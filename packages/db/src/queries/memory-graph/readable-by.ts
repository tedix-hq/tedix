import {
	and,
	eq,
	isNull,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { anyIds } from "../../core-store/pg-sql";
import type { DbClient } from "../../client";
import { memoryFacts, memoryFactVectors } from "../../schema-pg/tables/memory";
import { tedis } from "../../schema-pg/tables/tedis";
import { osWorkspaces } from "../../schema-pg/tables/workspaces";
import type { MemoryFact } from "../../schema/memory-facts";
import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";
import { openWorkspaceIds } from "../os-workspaces/workspaces";
import {
	type DecisionReader,
	openChatSessions,
	ORGANIZATION_ORIGIN,
} from "../rationale-records/readable-by";
import { refreshConsolidatedForFact } from "./consolidation";

/** What a personal tedi of these people learned; it belongs to its owner. */
function ownPersonalTedi(reader: DecisionReader): SQL {
	const userIds = [...new Set(reader.userIds)];
	return userIds.length
		? sql`${memoryFacts.tediId} IN (SELECT ${tedis.id} FROM ${tedis} WHERE ${tedis.scope} = 'personal' AND ${anyIds(tedis.ownerUserId, userIds)})`
		: sql`false`;
}

/** What a tedi learned in a chat this person can open. */
function learnedInReadableChat(reader: DecisionReader): SQL {
	const { visibility, sourceSessionId } = memoryFacts;
	return sql`(${visibility} = 'workspace' AND CASE
		WHEN ${sourceSessionId} LIKE 'workspace:%' THEN split_part(${sourceSessionId}, ':', 2) IN ${openWorkspaceIds(reader)}
		WHEN ${sourceSessionId} LIKE 'agent:main:chat-%' THEN ${sourceSessionId} IN ${openChatSessions(reader)}
		ELSE false
	END)`;
}

/**
 * The facts a person can read beside the organization's own: from chats they
 * can open, from their personal tedi, and what a tedi learned on work the
 * whole organization can open. An unknown origin is not shown.
 */
export function factReadableBy(reader: DecisionReader): SQL {
	return sql`(${learnedInReadableChat(reader)} OR (${memoryFacts.visibility} = 'private' AND (${ownPersonalTedi(reader)} OR (${memoryFacts.sourceSessionId} ~ ${ORGANIZATION_ORIGIN} AND ${memoryFacts.tediId} NOT IN (SELECT ${tedis.id} FROM ${tedis} WHERE ${tedis.scope} = 'personal' AND ${tedis.ownerUserId} IS NOT NULL)))))`;
}

/** Who a memory read answers: the people, and the tedi reading as itself. */
export type FactReader = DecisionReader & { tediId?: string };

/** Every fact this reader may be shown. Each read of stored facts asks this. */
export function factOpenTo(reader: FactReader): SQL {
	return sql`(${memoryFacts.visibility} IN ('org', 'shared') OR (${memoryFacts.visibility} = 'private' AND ${memoryFacts.tediId} = ${reader.tediId ?? ""}) OR ${factReadableBy(reader)})`;
}

/** The same question about a fact joined under another name. */
export function factIdOpenTo(factId: SQLWrapper, reader: FactReader): SQL {
	return sql`EXISTS (SELECT 1 FROM ${memoryFacts} WHERE ${memoryFacts.id} = ${factId} AND ${factOpenTo(reader)})`;
}

/** It came from a chat this person can open, or from their personal tedi. */
export function ownFact(reader: DecisionReader): SQL<boolean> {
	return sql<boolean>`coalesce(${learnedInReadableChat(reader)} OR (${memoryFacts.visibility} = 'private' AND ${ownPersonalTedi(reader)}), false)`;
}

/**
 * What was learned from this person: in a chat of a private workspace they
 * own, in a Home chat of theirs, or by their personal tedi.
 */
export function learnedFrom(reader: DecisionReader): SQL {
	const userIds = [...new Set(reader.userIds)];
	if (!userIds.length) return sql`false`;
	const { visibility, sourceSessionId } = memoryFacts;
	return sql`coalesce((${visibility} = 'private' AND ${ownPersonalTedi(reader)}) OR (${visibility} = 'workspace' AND CASE
		WHEN ${sourceSessionId} LIKE 'workspace:%' THEN split_part(${sourceSessionId}, ':', 2) IN (SELECT ${osWorkspaces.id} FROM ${osWorkspaces} WHERE ${osWorkspaces.visibility} = 'private' AND ${anyIds(osWorkspaces.ownerUserId, userIds)})
		WHEN ${sourceSessionId} LIKE 'agent:main:chat-%' THEN ${sourceSessionId} IN ${openChatSessions(reader)}
		ELSE false
	END), false)`;
}

/**
 * A fact this person may read, and whether it is theirs to change: it came
 * from a chat they can open or from their personal tedi.
 */
export async function getFactForPerson(
	db: DbClient,
	tenantScope: TenantScope,
	factId: string,
	reader: DecisionReader,
): Promise<{ fact: MemoryFact; own: boolean } | undefined> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	const [row] = await db
		.select({
			fact: memoryFacts,
			own: ownFact(reader).as("own"),
		})
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				eq(memoryFacts.id, factId),
				isNull(memoryFacts.archivedAt),
				isNull(memoryFacts.validTo),
				factOpenTo(reader),
			),
		);
	return row;
}

type ErasableFact = Pick<
	MemoryFact,
	| "id"
	| "organizationId"
	| "content"
	| "summary"
	| "tediId"
	| "sourceSessionId"
	| "visibility"
>;

/** A row without its words; it keeps the hash of its first ones. */
function erased(by: string, now: string) {
	return {
		content: "",
		summary: null,
		sourceUrl: null,
		topicKey: null,
		reviewStatus: "rejected" as const,
		usePolicy: "do_not_inject_automatically" as const,
		metadata: { forgotten: { at: now, by } },
		validTo: now,
		updatedAt: now,
	};
}

/** Index entries that repeat the fact's first sentence, from the same chat. */
function mentionsOf(fact: ErasableFact): SQL {
	const sentences = [fact.summary, fact.content.split("\n\n")[0]]
		.map((text) => text?.trim())
		.filter((text): text is string => Boolean(text));
	if (!sentences.length) return sql`false`;
	return and(
		eq(memoryFacts.organizationId, fact.organizationId),
		sql`${memoryFacts.tediId} IS NOT DISTINCT FROM ${fact.tediId}`,
		sql`${memoryFacts.sourceSessionId} IS NOT DISTINCT FROM ${fact.sourceSessionId}`,
		mentionRow(),
		or(
			...sentences.map(
				(text) => sql`strpos(${memoryFacts.content}, ${text}) > 0`,
			),
		),
	)!;
}

/** Rows that only note which tools and names came up; not facts to read. */
export function mentionRow(): SQL {
	return sql`coalesce(${memoryFacts.source}, '') LIKE 'entity://%'`;
}

/** What this fact replaced, from the same place. */
function earlierVersionsOf(fact: ErasableFact): SQL {
	return and(
		eq(memoryFacts.organizationId, fact.organizationId),
		sql`${memoryFacts.visibility} IS NOT DISTINCT FROM ${fact.visibility}`,
		sql`${memoryFacts.tediId} IS NOT DISTINCT FROM ${fact.tediId}`,
		fact.visibility === "workspace"
			? sql`${memoryFacts.sourceSessionId} IS NOT DISTINCT FROM ${fact.sourceSessionId}`
			: undefined,
		sql`${memoryFacts.id} IN (WITH RECURSIVE replaced(id) AS (
			SELECT target_fact_id FROM memory_edges WHERE source_fact_id = ${fact.id} AND relation_type = 'supersedes'
			UNION SELECT e.target_fact_id FROM memory_edges e JOIN replaced r ON e.source_fact_id = r.id WHERE e.relation_type = 'supersedes'
		) SELECT id FROM replaced)`,
	)!;
}

/** Erase the index entries that repeat a fact's old words. */
export async function forgetMentions(
	db: DbClient,
	fact: ErasableFact,
	by: string,
): Promise<void> {
	await db
		.update(memoryFacts)
		.set(erased(by, new Date().toISOString()))
		.where(mentionsOf(fact));
}

/**
 * Erase a fact's words, also from its earlier versions and from the index
 * entries that repeat them. The row keeps the hash of its first words, so
 * that the same sentence is not learned again.
 */
export async function forgetFact(
	db: DbClient,
	fact: ErasableFact,
	forgottenBy: string,
): Promise<boolean> {
	const values = erased(forgottenBy, new Date().toISOString());
	const copies = await db
		.select({ id: memoryFacts.id })
		.from(memoryFacts)
		.where(or(mentionsOf(fact), earlierVersionsOf(fact)));
	const copyIds = copies.map((copy) => copy.id);
	const [rows] = await db.batch([
		db
			.update(memoryFacts)
			.set(values)
			.where(
				and(
					eq(memoryFacts.id, fact.id),
					eq(memoryFacts.organizationId, fact.organizationId),
					isNull(memoryFacts.validTo),
				),
			)
			.returning({ id: memoryFacts.id }),
		db
			.update(memoryFacts)
			.set(values)
			.where(
				and(
					eq(memoryFacts.organizationId, fact.organizationId),
					anyIds(memoryFacts.id, copyIds),
				),
			),
		db
			.delete(memoryFactVectors)
			.where(anyIds(memoryFactVectors.factId, [fact.id, ...copyIds])),
	]);
	if (!(rows as unknown[]).length) return false;
	await refreshConsolidatedForFact(
		db,
		{ organizationId: fact.organizationId },
		fact.id,
	);
	return true;
}
