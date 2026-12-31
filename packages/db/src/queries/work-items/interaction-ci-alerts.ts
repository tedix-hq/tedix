import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { organizationMembers } from "../../schema-pg/tables/access";
import { workItemComments, workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { interactionColumns } from "./interaction-store";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { recordCardCreationEdges } from "../decision-graph-writers/card-creation";
import {
	and,
	eq,
	exists,
	inArray,
	notExists,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../../query-client";
import { nextInteractionDigestAt } from "./interaction-digests";
import { requireActivePrincipal, requireWorkItem } from "./factory-validation";
import { observerFlag } from "../repository-observer";
import { validateActor } from "@tedix/db/queries/work-items/interaction-creation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import {
	ciAlertReason,
	closeClearedInteractions,
} from "@tedix/db/queries/work-items/interaction-conditions";

interface RepositoryCiAlertParams {
	orgId: string;
	projectId: string;
	repository: string;
	branch: string;
	surface: string;
	sha: string;
	ownerTediId: string;
	escalationUserId: string;
	occurredAt?: string;
	now: string;
}

/** Acceptance supplies the CI decision. Close the ask and record that decision
 * together, without claiming that the checks recovered or the recipient replied. */
export function buildCloseAcceptedCiAlertStatements(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		specificationUpdateId: string;
		actorId: string;
		doneLooksLike: string;
		now: string;
	},
) {
	const request = workInteractions;
	const fence = p.specificationUpdateId;
	const scope = and(
		eq(request.orgId, p.orgId),
		eq(request.workItemId, p.workItemId),
	);
	const workAccepted = exists(
		db
			.select({ one: sql`1` })
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, p.orgId),
					eq(workItems.id, p.workItemId),
					eq(workItems.disposition, "accepted"),
					eq(workItems.admissionSpecRevision, fence),
				),
			),
	);
	const ownerOrAdmin = exists(
		db
			.select({ one: sql`1` })
			.from(organizationMembers)
			.where(
				and(
					eq(organizationMembers.organizationId, p.orgId),
					eq(organizationMembers.userId, p.actorId),
					eq(organizationMembers.kind, "human"),
					eq(organizationMembers.status, "active"),
					inArray(organizationMembers.role, ["owner", "admin"]),
				),
			),
	);
	return [
		db
			.update(request)
			.set({
				status: "cancelled",
				cancelledAt: p.now,
				resolutionFence: fence,
				version: sql`${request.version}+1`,
			})
			.where(
				and(
					scope,
					workAccepted,
					ownerOrAdmin,
					eq(request.status, "open"),
					eq(request.kind, "coordination"),
					eq(request.creatorType, "tedi"),
					eq(request.targetType, "user"),
					sql`${jsonRead(request.metadata, ["reason"])}=${ciAlertReason}`,
					sql`(${request.metadata}->'resolveWhen' IS NULL OR (
				${jsonRead(request.metadata, ["resolveWhen", "kind"])}='ci_green'
				AND ${jsonRead(request.metadata, ["resolveWhen", "workItemId"])}=${request.workItemId}
			))`,
				),
			),
		db.insert(workItemComments).select(
			db
				.select({
					id: sql<string>`${fence} || ':' || ${request.id}`.as("id"),
					workItemId: request.workItemId,
					orgId: request.orgId,
					authorType: sql<string>`'system'`.as("author_type"),
					authorId: sql<string>`'tedix'`.as("author_id"),
					body: sql<string>`${`Closed CI diagnosis request. The accepted decision is: ${p.doneLooksLike}`}`.as(
						"body",
					),
					metadata: sql<Record<string, JsonValue>>`jsonb_build_object(
					'source', 'ci-diagnosis-acceptance', 'requestId', ${request.id},
					'acceptedBy', ${p.actorId}::text
				)`.as("metadata"),
					createdAt: sql<string>`${p.now}`.as("created_at"),
				})
				.from(request)
				.where(and(scope, eq(request.resolutionFence, fence))),
		),
	] as const;
}

function repositoryCiScope(
	db: DbQueryClient,
	w: {
		orgId: SQLWrapper;
		projectId: SQLWrapper;
		metadata: SQLWrapper;
		repositoryObserver: SQLWrapper;
	},
	p: RepositoryCiAlertParams,
) {
	return and(
		eq(w.orgId, p.orgId),
		eq(w.projectId, p.projectId),
		sql`${observerFlag(db, w)}=1`,
		sql`${jsonRead(w.metadata, ["event", "kind"])}='ci_red'`,
		sql`${jsonRead(w.metadata, ["event", "repository"])}=${p.repository}`,
		sql`${jsonRead(w.metadata, ["event", "branch"])}=${p.branch}`,
		sql`${jsonRead(w.metadata, ["event", "surface"])}=${p.surface}`,
	);
}

export async function createRepositoryCiAlert(
	db: DbQueryClient,
	p: RepositoryCiAlertParams & {
		id: string;
		workItemId: string;
		subject: string;
		prompt: string;
	},
) {
	await validateActor(db, p.orgId, { type: "tedi", id: p.ownerTediId });
	await requireActivePrincipal(db, {
		orgId: p.orgId,
		type: "user",
		id: p.escalationUserId,
	});
	const work = await requireWorkItem(db, p.orgId, p.workItemId);
	const deadline = [work.deadline, work.dueDate]
		.filter((at): at is string => Boolean(at))
		.sort()[0];
	const urgent = Boolean(
		deadline && Date.parse(deadline) - Date.parse(p.now) < 86_400_000,
	);
	const metadata = JSON.stringify({
		reason: ciAlertReason,
		resolveWhen: { kind: "ci_green", workItemId: p.workItemId },
		notification: {
			state: urgent ? "immediate" : "deferred",
			reason: urgent ? "deadline_under_24h" : "quiet_batch",
			deliverAt: urgent ? p.now : nextInteractionDigestAt(p.now),
		},
	});
	const w = alias(workItems, "w");
	const a = alias(workInteractions, "a");
	const open = alias(workItems, "open_w");
	// work_items.id is the primary key, so the observation yields at most one row.
	const insert = db
		.insert(workInteractions)
		.select(
			db
				.select({
					id: sql<string>`${p.id}`.as("id"),
					orgId: sql<string>`${p.orgId}`.as("org_id"),
					workItemId: sql<string>`${p.workItemId}`.as("work_item_id"),
					kind: sql<"coordination">`'coordination'`.as("kind"),
					subject: sql<string>`${p.subject}`.as("subject"),
					prompt: sql<string>`${p.prompt}`.as("prompt"),
					creatorType: sql<"tedi">`'tedi'`.as("creator_type"),
					creatorId: sql<string>`${p.ownerTediId}`.as("creator_id"),
					targetType: sql<"user">`'user'`.as("target_type"),
					targetId: sql<string>`${p.escalationUserId}`.as("target_id"),
					createdAt: sql<string>`${p.now}`.as("created_at"),
					metadata: sql<
						Record<string, JsonValue>
					>`${sql`${metadata}::text::jsonb`}`.as("metadata"),
				})
				.from(w)
				.where(
					and(
						repositoryCiScope(db, w, p),
						eq(w.id, p.workItemId),
						inArray(w.disposition, ["proposed", "accepted"]),
						sql`${jsonRead(w.metadata, ["ciRecoveredAt"])} IS NULL`,
						notExists(
							db
								.select({ one: sql`1` })
								.from(a)
								.innerJoin(
									open,
									and(eq(open.orgId, a.orgId), eq(open.id, a.workItemId)),
								)
								.where(
									and(
										repositoryCiScope(db, open, p),
										eq(a.status, "open"),
										eq(a.kind, "coordination"),
										sql`${jsonRead(a.metadata, ["reason"])}=${ciAlertReason}`,
									),
								),
						),
					),
				),
		)
		.onConflictDoNothing();
	// D1 serializes batches. On Postgres, lock the alert scope before the
	// insert's READ COMMITTED snapshot so two first alerts cannot both insert.
	await db.batch([
		db
			.select({
				lock: sql`pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["repository-ci-alert", p.orgId, p.projectId, p.repository, p.branch, p.surface])}, 0))`,
			})
			.from(sql`(SELECT 1) AS ci_alert_lock`),
		insert,
	]);
	const created = await getWorkInteraction(db, {
		orgId: p.orgId,
		interactionId: p.id,
	});
	if (created) await recordCardCreationEdges(db, created, work);
}

/**
 * Keep the one open CI alert of a repository, branch and surface current.
 *
 * Only writes the deployed `work_interaction_*_guard` triggers accept: an open
 * request's subject and metadata (bar `notification`/`followThrough`) are
 * immutable, and a status change may not edit metadata. The red period's SHAs
 * and failure count therefore stay on the CI observations (`work_items`).
 * - red: restarts the coordination expiry window by stamping
 *   `metadata.notification.refreshedAt`; status and version stay unchanged;
 * - green: cancels the alert without touching its metadata.
 * Returns the alerts in scope it updated.
 */
export async function refreshRepositoryCiAlerts(
	db: DbQueryClient,
	p: RepositoryCiAlertParams & { green: boolean },
) {
	const scope = and(
		eq(workInteractions.orgId, p.orgId),
		eq(workInteractions.kind, "coordination"),
		eq(workInteractions.status, "open"),
		sql`${jsonRead(workInteractions.metadata, ["reason"])}=${ciAlertReason}`,
		eq(workInteractions.creatorType, "tedi"),
		eq(workInteractions.creatorId, p.ownerTediId),
		eq(workInteractions.targetType, "user"),
		eq(workInteractions.targetId, p.escalationUserId),
		// bound-params: SQL subquery binds a fixed scope, not one parameter per result
		inArray(
			workInteractions.workItemId,
			db
				.select({ id: workItems.id })
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, p.orgId),
						eq(workItems.projectId, p.projectId),
						sql`${observerFlag(db, workItems)}=1`,
						sql`${jsonRead(workItems.metadata, ["event", "kind"])}='ci_red'`,
						sql`${jsonRead(workItems.metadata, ["event", "repository"])}=${p.repository}`,
						sql`${jsonRead(workItems.metadata, ["event", "branch"])}=${p.branch}`,
						sql`${jsonRead(workItems.metadata, ["event", "surface"])}=${p.surface}`,
					),
				),
		),
	);
	if (!p.green)
		return db
			.update(workInteractions)
			.set({
				metadata: jsonWrite(
					workInteractions.metadata,
					["notification", "refreshedAt"],
					p.now,
				),
			})
			.where(scope)
			.returning(interactionColumns(db));
	return closeClearedInteractions(db, scope!, p.now, "CI checks are green.");
}
