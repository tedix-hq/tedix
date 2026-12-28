import { isMemberSubject, memberSubject } from "../member-subject";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { ConnectionAccessRequestSchema } from "@tedix/api-contract/schemas/connection-credentials";
import {
	organizationMembers,
	organizations,
} from "../../schema-pg/tables/access";
import { connectionInstances } from "../../schema-pg/tables/connections";
import { users } from "../../schema-pg/tables/organizations";
import { skillEntries } from "../../schema-pg/tables/skills";
import { tedis } from "../../schema-pg/tables/tedis";
import { workItems } from "../../schema-pg/tables/work";
import { workInteractionResponses } from "../../schema-pg/tables/work-interactions";
import { pgTextArray } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { type WorkInteraction } from "../../schema/work-interactions";
import { personalConnectionGrantsKey } from "../personal-connection-grants";
import { reviewEvent } from "../work-items/review-event";
import { getWorkItemById } from "../work-items/work-item-reads";
import { WorkControlError } from "../work-items/factory-validation";
import { getConnectionAccessOwner } from "./requests";

/**
 * An access card asked outside any Work hangs on a Work Item made only to hold
 * it, with the card's own id. Answering the card closes that holder in the same
 * batch; real Work a card is attached to is never touched.
 */
export async function closeAccessCardHolderStatements(
	db: DbQueryClient,
	request: WorkInteraction,
	at: string,
	/** True only when the answer was recorded. */
	answered: SQL,
) {
	if (request.workItemId !== request.id) return [];
	const holder = await getWorkItemById(db, request.id, request.orgId);
	if (holder?.disposition !== "proposed") return [];
	const own = and(
		eq(workItems.orgId, request.orgId),
		eq(workItems.id, holder.id),
	);
	return [
		db
			.update(workItems)
			.set({
				disposition: "cancelled",
				cancelledAt: at,
				updatedAt: at,
				version: sql`${workItems.version} + 1`,
			})
			.where(
				and(
					own,
					eq(workItems.version, holder.version),
					eq(workItems.disposition, "proposed"),
					answered,
				),
			),
		reviewEvent(db, {
			item: holder,
			system: true,
			actorId: "tedix",
			at,
			event: "work.cancelled",
			after: sql`EXISTS (SELECT 1 FROM ${workItems} closed_holder WHERE closed_holder.org_id = ${request.orgId} AND closed_holder.id = ${holder.id} AND closed_holder.version = ${holder.version + 1} AND closed_holder.cancelled_at = ${at})`,
			payload: {
				reason: "The access card this item held was answered.",
				requestId: request.id,
			},
		}),
	];
}

/** Run in the same batch as the winning inbox response. */
export async function buildConnectionAccessGrantStatements(
	db: DbQueryClient,
	request: WorkInteraction,
	responseId: string,
	responder: { type: string; id: string },
) {
	const input = ConnectionAccessRequestSchema.parse(
		request.metadata.connectionAccess,
	);
	if (
		request.creatorType !== "system" ||
		request.creatorId !== "tedix" ||
		input.organizationId !== request.orgId ||
		responder.type !== "user" ||
		responder.id !== input.ownerUserId
	)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Only the connection owner can approve access",
		);
	const [member] = await db
		.select({
			subject: memberSubject<string>(organizationMembers.userId).as(
				"member_subject",
			),
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, request.orgId),
				eq(organizationMembers.userId, input.ownerUserId),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
			),
		)
		.limit(1);
	if (!member)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Connection owner is no longer active",
		);
	const owner = await getConnectionAccessOwner(db, {
		...input,
		personalUserId: input.scope === "user" ? member.subject : undefined,
	});
	if (owner !== input.ownerUserId)
		throw new WorkControlError(
			"CONFLICT",
			"Connection ownership changed; request access again",
		);
	const liveConsumer = sql`EXISTS (SELECT 1 FROM ${tedis} WHERE ${tedis.id}=${input.tediId} AND ${tedis.organizationId}=${input.organizationId} AND ${tedis.retiredAt} IS NULL)`;
	const liveSkill = input.skill
		? sql`EXISTS (SELECT 1 FROM ${skillEntries} WHERE ${skillEntries.id}=${input.skill.id} AND ${skillEntries.organizationId}=${input.organizationId} AND ${skillEntries.revision}=${input.skill.revision})`
		: sql`1=1`;
	const liveOwner = sql`EXISTS (SELECT 1 FROM ${organizationMembers} WHERE ${organizationMembers.organizationId}=${input.organizationId} AND ${organizationMembers.userId}=${input.ownerUserId} AND ${isMemberSubject(organizationMembers.userId, member.subject)} AND ${organizationMembers.status}='active' AND ${organizationMembers.kind}='human' ${input.scope === "tenant" && !input.connectionInstanceId ? sql`AND ${organizationMembers.role}='owner'` : sql``})`;
	const liveAccount = input.connectionInstanceId
		? sql`EXISTS (SELECT 1 FROM ${connectionInstances} WHERE ${connectionInstances.id}=${input.connectionInstanceId} AND ${connectionInstances.providerId}=${input.providerId} AND ${connectionInstances.ownerUserId}=${member.subject} AND ${input.scope === "user" ? sql`${connectionInstances.organizationId} IS NULL` : sql`${connectionInstances.organizationId}=${input.organizationId}`})`
		: sql`1=1`;
	const valid = and(liveConsumer, liveSkill, liveOwner, liveAccount)!;
	const receipt = sql`EXISTS (SELECT 1 FROM ${workInteractionResponses} WHERE ${workInteractionResponses.orgId}=${request.orgId} AND ${workInteractionResponses.id}=${responseId} AND ${workInteractionResponses.interactionId}=${request.id} AND ${workInteractionResponses.responderType}='user' AND ${workInteractionResponses.responderId}=${input.ownerUserId} AND ${workInteractionResponses.responseKind}='handoff_accepted' AND ${workInteractionResponses.resolvesRequest}=true)`;
	const table = input.scope === "user" ? users : organizations;
	const capacities: SQL[] = [];
	const statements = [
		undefined,
		...(input.connectionInstanceId ? [input.connectionInstanceId] : []),
	].map((instanceId) => {
		const key =
			input.scope === "user"
				? personalConnectionGrantsKey(
						input.organizationId,
						input.providerId,
						instanceId,
					)
				: `${encodeURIComponent(input.providerId)}:${encodeURIComponent(instanceId ?? "")}`;
		const arrayKey = input.skill ? "skills" : "tediIds";
		const consumer = input.skill
			? sql`${sql.param(input.skill, table.metadata)}::jsonb`
			: sql`to_jsonb(${input.tediId}::text)`;
		const ownerId =
			input.scope === "user" ? input.ownerUserId : input.organizationId;
		const grant = ["connectionConsumerGrants", key];
		const mode = sql`${table.metadata} #>> ${pgTextArray([...grant, "mode"])}::text[]`;
		const createMissing =
			input.scope === "user" ? sql`${mode} IS NULL` : sql`false`;
		const policy = {
			mode: "selected",
			tediIds: input.skill ? [] : [input.tediId],
			skills: input.skill ? [input.skill] : [],
		};
		const initial = sql`jsonb_set(coalesce(${table.metadata}, '{}'::jsonb), '{connectionConsumerGrants}', coalesce(${table.metadata} -> 'connectionConsumerGrants', '{}'::jsonb) || jsonb_build_object(${key}::text, ${sql.param(policy, table.metadata)}::jsonb))`;
		const writable = sql`(${mode}='selected' OR ${createMissing})`;

		const listPath = pgTextArray([...grant, arrayKey]);
		const list = sql`${table.metadata} #> ${listPath}::text[]`;
		const same = input.skill
			? sql`value ->> 'id' = ${input.skill.id}::text AND value -> 'revision' = to_jsonb(${input.skill.revision}::bigint)`
			: sql`value = to_jsonb(${input.tediId}::text)`;
		const elements = sql`jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} ELSE '[]'::jsonb END) AS value`;
		// json_array_length() is NULL for an absent or JSON-null list and 0 for a non-array.
		const length = sql`CASE WHEN coalesce(jsonb_typeof(${list}), 'null') = 'null' THEN NULL WHEN jsonb_typeof(${list}) = 'array' THEN jsonb_array_length(${list}) ELSE 0 END`;
		capacities.push(
			sql`EXISTS (SELECT 1 FROM ${table} WHERE ${table.id}=${ownerId} AND (${mode} IS NULL OR ${mode}='all' OR (${length}<100 OR EXISTS (SELECT 1 FROM ${elements} WHERE ${same}))))`,
		);
		return db
			.update(table)
			.set({
				metadata: sql`CASE WHEN ${createMissing} THEN ${initial} ELSE jsonb_set(${table.metadata}, ${listPath}::text[], CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} || jsonb_build_array(${consumer}) WHEN ${list} IS NULL THEN jsonb_build_array(${consumer}) ELSE ${list} END, true) END`,
				updatedAt: new Date().toISOString(),
			})
			.where(
				and(
					eq(table.id, ownerId),
					receipt,
					valid,
					writable,
					sql`NOT EXISTS (SELECT 1 FROM ${elements} WHERE ${same})`,
				),
			);
	});
	return { statements, valid: and(valid, ...capacities)! };
}
