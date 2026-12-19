import {
	and,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	lte,
	notExists,
	notInArray,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite } from "../../core-store/dialect";
import { chunkForBoundParams } from "../../utils/batch";
import { organizationMembers } from "../../schema/organization-members";
import { tedis } from "../../schema/tedis";
import { workInteractions } from "../../schema/work-interactions";
import { workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import { type CommitmentChange } from "./commitment-changes";

/** Recheck canonical ownership/state before creating an operator-visible ask. */
export async function getCommitmentFollowupTarget(
	db: DbClient,
	change: CommitmentChange,
	now: string,
): Promise<{
	id: string;
	title: string;
	personId: string;
	ownerId: string;
	targetType: "user" | "tedi";
	openInteractionId: string | null;
} | null> {
	if (!["overdue", "idle"].includes(change.state)) return null;
	if (change.kind === "interaction") {
		const i = alias(coreTable(db, workInteractions), "i");
		const m = alias(coreTable(db, organizationMembers), "m");
		const t = alias(coreTable(db, tedis), "t");
		const w = alias(coreTable(db, workItems), "w");
		const [interaction] = await db
			.select({
				id: sql<string>`coalesce(${i.workItemId},${i.id})`.as("id"),
				title: sql<string>`${i.subject}`.as("title"),
				personId: sql<string>`${i.targetId}`.as("personId"),
				ownerId: sql<string>`${m.userId}`.as("ownerId"),
				openInteractionId: sql<string>`${i.id}`.as("openInteractionId"),
			})
			.from(i)
			.innerJoin(
				m,
				and(
					eq(m.organizationId, i.orgId),
					eq(m.userId, i.targetId),
					eq(m.status, "active"),
				),
			)
			.innerJoin(
				t,
				and(
					eq(t.id, change.tediId),
					eq(t.organizationId, i.orgId),
					eq(t.scope, "personal"),
					eq(t.status, "active"),
					eq(t.ownerUserId, m.userId),
				),
			)
			.where(
				and(
					eq(i.orgId, change.orgId),
					eq(i.id, change.objectId),
					eq(i.targetType, "user"),
					eq(i.status, "open"),
					or(isNull(i.expiresAt), gt(i.expiresAt, now)),
					or(
						lte(i.dueAt, now),
						and(
							isNull(i.dueAt),
							lte(
								i.createdAt,
								new Date(Date.parse(now) - 172_800_000).toISOString(),
							),
						),
					),
					or(
						isNull(i.workItemId),
						exists(
							db
								.select({ one: sql`1` })
								.from(w)
								.where(
									and(
										eq(w.orgId, i.orgId),
										eq(w.id, i.workItemId),
										notInArray(w.disposition, ["completed", "cancelled"]),
									),
								),
						),
					),
				),
			)
			.limit(1);
		return interaction ? { ...interaction, targetType: "user" } : null;
	}
	if (change.kind !== "work") return null;
	const w = alias(coreTable(db, workItems), "w");
	const m = alias(coreTable(db, organizationMembers), "m");
	const t = alias(coreTable(db, tedis), "t");
	const a = alias(coreTable(db, workAttempts), "a");
	const [work] = await db
		.select({
			id: w.id,
			title: w.title,
			ownerId: sql<string>`${m.userId}`.as("ownerId"),
			personId: sql<string>`case when ${w.workKind} = 'coding' then coalesce(
				(select id from tedis where organization_id = ${w.orgId} and id = ${w.stewardId}
				 and ${w.stewardType} = 'tedi' and status = 'active'), ${t.id}) else ${m.userId} end`.as(
				"personId",
			),
			targetType: sql<
				"user" | "tedi"
			>`case when ${w.workKind} = 'coding' then 'tedi' else 'user' end`.as(
				"targetType",
			),
		})
		.from(w)
		.innerJoin(
			m,
			and(
				eq(m.organizationId, w.orgId),
				eq(m.userId, w.accountableOwnerId),
				eq(m.status, "active"),
			),
		)
		.innerJoin(
			t,
			and(
				eq(t.id, change.tediId),
				eq(t.organizationId, w.orgId),
				eq(t.status, "active"),
				eq(t.scope, "personal"),
				eq(t.ownerUserId, m.userId),
			),
		)
		.where(
			and(
				eq(w.orgId, change.orgId),
				eq(w.id, change.objectId),
				eq(w.accountableOwnerType, "user"),
				notInArray(w.disposition, ["completed", "cancelled"]),
				or(
					sql`coalesce(${w.deadline}, ${w.dueDate}) <= ${now}`,
					and(
						eq(w.disposition, "accepted"),
						sql`coalesce(${w.updatedAt}, ${w.acceptedAt}, ${w.createdAt}) <= ${new Date(Date.parse(now) - 172_800_000).toISOString()}`,
						notExists(
							db
								.select({ one: sql`1` })
								.from(a)
								.where(
									and(
										eq(a.orgId, w.orgId),
										eq(a.workItemId, w.id),
										eq(a.runtimeState, "running"),
										gt(a.expiresAt, now),
									),
								),
						),
					),
				),
			),
		)
		.limit(1);
	if (!work) return null;
	const interactions = coreTable(db, workInteractions);
	const [open] = await db
		.select({ id: interactions.id })
		.from(interactions)
		.where(
			and(
				eq(interactions.orgId, change.orgId),
				eq(interactions.workItemId, work.id),
				sql`${jsonRead(db, interactions.metadata, ["digestDate"])} IS NULL`,
				eq(interactions.status, "open"),
				or(isNull(interactions.expiresAt), gt(interactions.expiresAt, now)),
			),
		)
		.orderBy(sql`${interactions.createdAt} DESC`, interactions.id)
		.limit(1);
	return { ...work, openInteractionId: open?.id ?? null };
}

/** A tedi may read the requests it created or that are addressed to it. */
export async function listTediReadableInteractionIds(
	db: DbClient,
	p: { orgId: string; tediId: string; ids: string[] },
): Promise<Set<string>> {
	const i = coreTable(db, workInteractions);
	const readable = new Set<string>();
	for (const ids of chunkForBoundParams(p.ids, 50))
		for (const row of await db
			.select({ id: i.id })
			.from(i)
			.where(
				and(
					eq(i.orgId, p.orgId),
					inArray(i.id, ids),
					or(
						and(eq(i.creatorType, "tedi"), eq(i.creatorId, p.tediId)),
						and(eq(i.targetType, "tedi"), eq(i.targetId, p.tediId)),
					),
				),
			))
			readable.add(row.id);
	return readable;
}

export async function listCommitmentDigestItems(
	db: DbClient,
	p: { orgId: string; ownerId: string; now: string },
) {
	const w = coreTable(db, workItems);
	const a = coreTable(db, workAttempts);
	return db
		.select({ id: w.id, title: w.title })
		.from(w)
		.where(
			and(
				eq(w.orgId, p.orgId),
				eq(w.accountableOwnerType, "user"),
				eq(w.accountableOwnerId, p.ownerId),
				notInArray(w.disposition, ["completed", "cancelled"]),
				or(
					sql`coalesce(${w.deadline}, ${w.dueDate}) <= ${p.now}`,
					and(
						eq(w.disposition, "accepted"),
						sql`coalesce(${w.updatedAt}, ${w.acceptedAt}, ${w.createdAt}) <= ${new Date(Date.parse(p.now) - 172_800_000).toISOString()}`,
						notExists(
							db
								.select({ one: sql`1` })
								.from(a)
								.where(
									and(
										eq(a.orgId, w.orgId),
										eq(a.workItemId, w.id),
										eq(a.runtimeState, "running"),
										gt(a.expiresAt, p.now),
									),
								),
						),
					),
				),
			),
		)
		.orderBy(w.id)
		.limit(201);
}

/** An owner/day ID makes retries preserve the original snapshot and its answer. */
export async function insertCommitmentDigest(
	db: DbClient,
	p: {
		id: string;
		orgId: string;
		ownerId: string;
		tediId: string;
		workItemIds: string[];
		subject: string;
		prompt: string;
		target: { type: "user" | "tedi" | "external_agent"; id: string };
		now: string;
	},
): Promise<string> {
	const i = coreTable(db, workInteractions);
	await db
		.insert(i)
		.values({
			id: p.id,
			orgId: p.orgId,
			workItemId: p.workItemIds[0]!,
			kind: "coordination",
			subject: p.subject,
			prompt: p.prompt,
			creatorType: "tedi",
			creatorId: p.tediId,
			targetType: p.target.type,
			targetId: p.target.id,
			createdAt: p.now,
			metadata: {
				source: "commitment_followup",
				digestDate: p.now.slice(0, 10),
				digestOwnerId: p.ownerId,
				workItemIds: p.workItemIds,
			},
		})
		.onConflictDoNothing({ target: [i.orgId, i.id] });
	return p.id;
}

export async function recordCommitmentFollowupAttention(
	db: DbClient,
	p: {
		orgId: string;
		interactionId: string;
		commitmentKey: string;
		dedupeKey: string;
		decisionClass: "deadline.owner.commitment" | "personal.proposal.commitment";
	},
): Promise<void> {
	const i = coreTable(db, workInteractions);
	const metadata = [
		["commitmentKey", p.commitmentKey],
		["dedupeKey", p.dedupeKey],
		["decisionClass", p.decisionClass],
	].reduce<SQL>(
		(document, [key, value]) => jsonWrite(db, document, [key!], value),
		sql`${i.metadata}`,
	);
	await db.update(i).set({ metadata, version: sql`${i.version} + 1` })
		.where(sql`${i.orgId} = ${p.orgId} AND ${i.id} = ${p.interactionId}
		AND ${i.status} = 'open' AND coalesce(${jsonRead(db, i.metadata, ["dedupeKey"])}, '') <> ${p.dedupeKey}
		AND ${i.kind} = 'question'
		AND (${p.commitmentKey} LIKE 'interaction:%' OR ${i.subject} LIKE 'Follow up:%'
		 OR ${jsonRead(db, i.metadata, ["commitmentKey"])} IS NOT NULL)
		AND coalesce(${jsonRead(db, i.metadata, ["decisionDeck", "kind"])}, '') <> 'approval'
		AND ${jsonRead(db, i.metadata, ["approvalOperation"])} IS NULL`);
}
