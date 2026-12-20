import {
	capabilityKeys,
	findMissingCapability,
} from "@tedix/api-contract/utils/capability-match";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { and, eq, exists, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { capabilityLinks, orgCapabilities } from "../../schema/capabilities";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../../schema/external-agent-identity";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	type WorkItem,
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { buildExternalSessionStatement } from "./factory-validation";
import {
	WORK_ASSIGNED_EVENT_TYPE,
	workAssignmentPayload,
} from "./work-item-lifecycle-statements";

/**
 * Reassignment names a harness, not a session. Look for an active principal
 * known to run that harness with all the required links on that one principal.
 * The actual session and its links are checked again at admission.
 */
export async function idleTargetCapabilities(
	db: DbQueryClient,
	input: { orgId: string; executor: string; required: string[] },
): Promise<string[]> {
	if (!input.required.length) return [];
	const sessions = coreTable(db, externalAgentSessions);
	const principals = coreTable(db, externalAgentPrincipals);
	const capabilities = coreTable(db, orgCapabilities);
	const links = coreTable(db, capabilityLinks);
	const rows = await db
		.select({
			principal: sql<string>`${principals.id}`.as("capability_principal_id"),
			id: capabilities.id,
			slug: capabilities.slug,
		})
		.from(
			coreStore(db) === "postgres"
				? links
				: sql`${links} INDEXED BY idx_capability_links_org_entity`,
		)
		.innerJoin(
			principals,
			and(
				eq(principals.organizationId, input.orgId),
				eq(principals.id, links.entityId),
				eq(principals.status, "active"),
			),
		)
		.innerJoin(
			capabilities,
			and(
				eq(capabilities.organizationId, input.orgId),
				eq(capabilities.id, links.capabilityId),
				eq(capabilities.status, "active"),
			),
		)
		.where(
			and(
				eq(links.organizationId, input.orgId),
				eq(links.entityKind, "external_agent"),
				exists(
					db
						.select({ id: sessions.id })
						.from(sessions)
						.where(
							and(
								eq(sessions.organizationId, input.orgId),
								eq(sessions.principalId, principals.id),
								eq(sessions.harness, input.executor),
								eq(sessions.status, "active"),
							),
						),
				),
			),
		);
	const byPrincipal = new Map<string, string[]>();
	for (const { principal, id, slug } of rows) {
		const available = byPrincipal.get(principal) ?? [];
		available.push(id, slug);
		byPrincipal.set(principal, available);
	}
	for (const available of byPrincipal.values())
		if (!findMissingCapability(input.required, capabilityKeys(available)))
			return available;
	return [];
}

function placementReceipt(item: WorkItem) {
	const metadata = item.metadata;
	const move = metadata?.idleReassignment;
	if (
		item.executorType !== "external_agent" ||
		metadata?.onlyExecutor === true ||
		metadata?.requiredExecutor ||
		metadata?.executorRequirement ||
		(Array.isArray(metadata?.tags) &&
			metadata.tags.some(
				(tag) => typeof tag === "string" && tag.startsWith("requires:"),
			)) ||
		!isRecord(move) ||
		move.reason !== "chosen" ||
		move.version !== item.version ||
		move.to !== item.executorId ||
		!isRecord(move.routingPick) ||
		move.routingPick.executor !== item.executorId ||
		typeof move.id !== "string"
	)
		return;
	return move.id;
}

/** Work metadata alone cannot turn a personal assignment into a Placement pick. */
export async function hasRunnerPlacement(db: DbQueryClient, item: WorkItem) {
	const id = placementReceipt(item);
	if (!id) return false;
	const comments = coreTable(db, d1WorkItemComments);
	const [receipt] = await db
		.select({ id: comments.id })
		.from(comments)
		.where(
			and(
				eq(comments.id, id),
				eq(comments.orgId, item.orgId),
				eq(comments.workItemId, item.id),
				eq(comments.authorType, "system"),
				eq(comments.authorId, "lane-dispatch"),
			),
		)
		.limit(1);
	return Boolean(receipt);
}

/** Return the item to automatic routing only if a different session wins the
 * Attempt. Keep the admitted specification and the original dispatch history. */
export async function placementReleaseStatements(
	db: DbQueryClient,
	item: WorkItem,
	input: {
		attemptId: string;
		startedAt: string;
		principalId: string;
		sessionId: string;
		externalSessionKey: string;
	},
) {
	const receiptId = placementReceipt(item);
	if (!receiptId) return [];
	const [session] = await buildExternalSessionStatement(db, {
		orgId: item.orgId,
		...input,
	});
	if (!session || session.harness === item.executorId) return [];
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const events = coreTable(db, d1WorkEvents);
	const to = { type: "external_agent", id: "any-local" };
	const winner = and(
		eq(attempts.id, input.attemptId),
		eq(attempts.orgId, item.orgId),
		eq(attempts.workItemId, item.id),
	);
	return [
		db
			.update(items)
			.set({
				executorId: to.id,
				updatedAt: input.startedAt,
				metadata: jsonWrite(db, items.metadata, ["idleReassignment"], null),
			})
			.where(
				and(
					eq(items.orgId, item.orgId),
					eq(items.id, item.id),
					eq(items.admissionSpecRevision, item.admissionSpecRevision),
					eq(items.version, item.version),
					sql`${jsonRead(db, items.metadata, ["idleReassignment", "id"])} = ${receiptId}`,
					exists(db.select({ id: attempts.id }).from(attempts).where(winner)),
				),
			),
		db.insert(events).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					orgId: attempts.orgId,
					workItemId: attempts.workItemId,
					attemptId: attempts.id,
					eventType: sql<string>`${WORK_ASSIGNED_EVENT_TYPE}`.as("event_type"),
					actorType: sql<"system">`'system'`.as("actor_type"),
					actorId: sql<string>`'lane-dispatch'`.as("actor_id"),
					actorSessionId: sql<null>`NULL`.as("actor_session_id"),
					payload: sql<
						Record<string, never>
					>`${jsonParameter(db, { ...workAssignmentPayload(to, item), workItemVersion: item.version, harness: session.harness })}`.as(
						"payload",
					),
					occurredAt: attempts.startedAt,
				})
				.from(attempts)
				.where(winner),
		),
	];
}
