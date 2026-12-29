import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { anyIds } from "../../core-store/pg-sql";
import type { DbClient } from "../../client";
import { memoryFacts, memoryFactVectors } from "../../schema-pg/tables/memory";
import { tedis } from "../../schema-pg/tables/tedis";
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

/** It came from a chat this person can open, or from their personal tedi. */
export function ownFact(reader: DecisionReader): SQL<boolean> {
	return sql<boolean>`coalesce(${learnedInReadableChat(reader)} OR (${memoryFacts.visibility} = 'private' AND ${ownPersonalTedi(reader)}), false)`;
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
				sql`(${memoryFacts.visibility} IN ('org', 'shared') OR ${factReadableBy(reader)})`,
			),
		);
	return row;
}

/**
 * Erase a fact's words, also from its earlier versions. The row keeps the
 * hash of its first words, so that the same sentence is not learned again.
 */
export async function forgetFact(
	db: DbClient,
	fact: Pick<MemoryFact, "id" | "organizationId">,
	forgottenBy: string,
): Promise<boolean> {
	const now = new Date().toISOString();
	const [rows] = await db.batch([
		db
			.update(memoryFacts)
			.set({
				content: "",
				summary: null,
				sourceUrl: null,
				topicKey: null,
				reviewStatus: "rejected",
				usePolicy: "do_not_inject_automatically",
				metadata: { forgotten: { at: now, by: forgottenBy } },
				validTo: now,
				updatedAt: now,
			})
			.where(
				and(
					eq(memoryFacts.id, fact.id),
					eq(memoryFacts.organizationId, fact.organizationId),
					isNull(memoryFacts.validTo),
				),
			)
			.returning({ id: memoryFacts.id }),
		db.delete(memoryFactVectors).where(eq(memoryFactVectors.factId, fact.id)),
	]);
	if (!(rows as unknown[]).length) return false;
	await refreshConsolidatedForFact(
		db,
		{ organizationId: fact.organizationId },
		fact.id,
	);
	return true;
}
