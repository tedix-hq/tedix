import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import type { RunnerRoutingPick } from "@tedix/api-contract/schemas/runner-policy";
import { and, eq, exists, sql } from "drizzle-orm";
import { capabilityLinks, orgCapabilities } from "../../schema/capabilities";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../../schema/external-agent-identity";
import {
	capabilityKeys,
	findMissingCapability,
} from "@tedix/api-contract/utils/capability-match";
import { COMMITMENT_REMINDER_SOURCE } from "@tedix/api-contract/utils/commitment-reminder";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter, jsonRead } from "../../core-store/dialect";
import {
	workItems as d1WorkItems,
	workItemStoredColumns,
	workAttempts as d1WorkAttempts,
	workItemComments as d1WorkItemComments,
	workEvents as d1WorkEvents,
} from "../../schema/work-items";
import { workInteractions as d1WorkInteractions } from "../../schema/work-factory";
import {
	getScopedWorkItem,
	selectedStoredColumns,
	WorkFactoryError,
} from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";
import { WORK_ASSIGNED_EVENT_TYPE, workAssignmentPayload } from "./crud";
import { laneAgentFailures } from "./attempt-limit";
import { isReviewWork } from "./human-wait";
import { isRecord } from "@tedix/api-contract/utils/is-record";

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

/** Assignment bookkeeping must never create a fresh revision that clears a hold. */
export async function reassignIdleWork(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		expectedVersion: number;
		executor: string;
		fromExecutor: string;
		unavailableSince: string;
		minimumIdleMinutes: number;
		reason: "unreachable" | "unavailable" | "chosen";
		/** Why the tool cannot take Work, in plain words, for the item's comment. */
		detail?: string;
		routingPick?: RunnerRoutingPick;
		availableCapabilities?: string[];
		now?: string;
	},
) {
	const workItems = coreTable(db, d1WorkItems);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItemComments = coreTable(db, d1WorkItemComments);
	const workEvents = coreTable(db, d1WorkEvents);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const item = await getScopedWorkItem(db, input.orgId, input.workItemId);
	const now = input.now ?? new Date().toISOString();
	const age = Date.parse(now) - Date.parse(input.unavailableSince);
	const tags: unknown[] = Array.isArray(item.metadata?.tags)
		? item.metadata.tags
		: [];
	const block = item.metadata?.runBlock;
	const capabilityReroute =
		isRecord(block) &&
		block.version === item.version &&
		block.kind === "capability" &&
		block.reroute === true;
	if (
		!LocalExecutorSchema.safeParse(input.executor).success ||
		!(
			LocalExecutorSchema.safeParse(input.fromExecutor).success ||
			(input.reason === "chosen" && input.fromExecutor === "any-local")
		) ||
		(input.routingPick &&
			(input.reason !== "chosen" ||
				input.routingPick.executor !== input.executor)) ||
		input.executor === input.fromExecutor ||
		(capabilityReroute &&
			Array.isArray(block.excludedExecutors) &&
			block.excludedExecutors.includes(input.executor)) ||
		!Number.isFinite(age) ||
		input.minimumIdleMinutes < 1 ||
		(input.reason !== "chosen" && age < input.minimumIdleMinutes * 60_000) ||
		item.version !== input.expectedVersion ||
		item.executorType !== "external_agent" ||
		item.executorId !== input.fromExecutor ||
		item.disposition !== "accepted" ||
		!item.projectId ||
		!item.acceptanceContract ||
		findMissingCapability(
			item.requiredCapabilities,
			capabilityKeys(input.availableCapabilities ?? []),
		) !== undefined ||
		item.requiredAuthorities.length ||
		// Only fields a person set keep Work on its tool, never its wording.
		item.metadata?.onlyExecutor === true ||
		item.metadata?.requiredExecutor ||
		item.metadata?.executorRequirement ||
		tags.some(
			(tag) => typeof tag === "string" && tag.startsWith("requires:"),
		) ||
		item.dispatchState !== "ready"
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work requires its assigned executor or is not eligible for idle reassignment",
		);
	const receiptId = crypto.randomUUID();
	const metadata = {
		...item.metadata,
		idleReassignment: {
			id: receiptId,
			from: input.fromExecutor,
			to: input.executor,
			reason: input.reason,
			...(input.detail ? { detail: input.detail } : {}),
			...(input.routingPick ? { routingPick: input.routingPick } : {}),
			// The revision it was decided on, so a pick is not asked again.
			version: item.version,
			unavailableSince: input.unavailableSince,
			at: now,
		},
	};
	const fence = and(
		eq(workItems.orgId, input.orgId),
		eq(workItems.id, item.id),
		eq(workItems.version, input.expectedVersion),
		eq(workItems.executorType, "external_agent"),
		eq(workItems.executorId, input.fromExecutor),
		eq(workItems.disposition, "accepted"),
		eq(workItems.admissionSpecRevision, item.admissionSpecRevision),
		sql`(${workItems.startAt} IS NULL OR ${workItems.startAt} <= ${now})`,
		// Unresolved leases and retained user/deferred/success results stay with
		// their runner. When the runner itself reports its tool unavailable, it
		// has already checked its own records for a kept result, so a cancelled
		// Attempt (a restart, or a run its tool refused) no longer pins the Work.
		sql`NOT EXISTS (SELECT 1 FROM ${workAttempts} WHERE ${workAttempts.orgId} = ${input.orgId} AND ${workAttempts.workItemId} = ${item.id}
			AND (${workAttempts.outcome} IS NULL OR (${workAttempts.outcome} NOT IN (${sql.join(
				(input.reason === "unavailable"
					? ["failed", "expired", "cancelled"]
					: ["failed", "expired"]
				).map((outcome) => sql`${outcome}`),
				sql`, `,
			)}) AND ${jsonRead(db, workAttempts.metadata, ["dispatchVersion"], "number")} = ${item.version}
				AND NOT (${workAttempts.outcome} = 'cancelled'
					AND ${workItems.executorId} = 'any-local'
					AND coalesce(${jsonRead(db, workItems.metadata, ["runBlock", "kind"])}, '') = 'capability'
					AND coalesce(${jsonRead(db, workAttempts.metadata, ["laneResult", "blocked", "kind"])}, '') = 'capability'
				))))`,
		sql`${laneAgentFailures(db)} < 3`,
		// Status follow-ups and automated review deadline cards do not block admission.
		sql`NOT EXISTS (SELECT 1 FROM ${workInteractions} WHERE ${workInteractions.orgId} = ${input.orgId} AND ${workInteractions.workItemId} = ${item.id} AND ${workInteractions.status} = 'open'
			AND (${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt} > ${now})
			AND COALESCE(${jsonRead(db, workInteractions.metadata, ["source"])}, '') <> ${COMMITMENT_REMINDER_SOURCE}
			AND (${capabilityReroute ? sql`NOT (${workInteractions.kind} = 'handoff' AND COALESCE(${jsonRead(db, workInteractions.metadata, ["source"])}, '') = 'work-run-block')` : sql`true`})
			AND NOT (${isReviewWork(db)} AND COALESCE(${jsonRead(db, workInteractions.metadata, ["source"])}, '') = 'deadline-decisions'))`,
	);
	const why =
		input.detail ??
		(input.reason === "chosen"
			? "the decision model chose it"
			: input.reason === "unreachable"
				? `no ${input.fromExecutor} runner is running`
				: `${input.fromExecutor} cannot take Work`);
	const body = `Reassigned from ${input.fromExecutor} to ${input.executor}: ${why}, since ${input.unavailableSince} (waited at least ${input.minimumIdleMinutes} minutes). Work revision ${item.version} and failure holds preserved. Set metadata.onlyExecutor to keep a task on its tool.`;
	const [changed] = await db.batch([
		db
			.update(workItems)
			.set({
				metadata,
				executorType: "external_agent",
				executorId: input.executor,
				updatedAt: now,
				// Fence stale preparations without resetting revision-based failure holds.
				admissionSpecRevision:
					coreStore(db) === "postgres"
						? sql`gen_random_uuid()::text`
						: sql`lower(hex(randomblob(16)))`,
			})
			.where(fence)
			.returning(selectedStoredColumns(db, d1WorkItems, workItemStoredColumns)),
		// The `work.item.assigned` ledger row, written only with this receipt.
		db.insert(workEvents).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					orgId: workItems.orgId,
					workItemId: workItems.id,
					attemptId: sql<null>`NULL`.as("attempt_id"),
					eventType: sql<string>`${WORK_ASSIGNED_EVENT_TYPE}`.as("event_type"),
					actorType: sql<"system">`'system'`.as("actor_type"),
					actorId: sql<string>`'lane-dispatch'`.as("actor_id"),
					actorSessionId: sql<null>`NULL`.as("actor_session_id"),
					payload: sql<Record<string, never>>`${jsonParameter(db, {
						...workAssignmentPayload(
							{ type: "external_agent", id: input.executor },
							{
								executorType: "external_agent",
								executorId: input.fromExecutor,
							},
						),
						workItemVersion: item.version,
					})}`.as("payload"),
					occurredAt: sql<string>`${now}`.as("occurred_at"),
				})
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, input.orgId),
						eq(workItems.id, item.id),
						sql`${jsonRead(db, workItems.metadata, ["idleReassignment", "id"])} = ${receiptId}`,
					),
				),
		),
		db.insert(workItemComments).select(
			db
				.select({
					id: sql<string>`${receiptId}`.as("id"),
					orgId: workItems.orgId,
					workItemId: workItems.id,
					authorType: sql<string>`'system'`.as("author_type"),
					authorId: sql<string>`'lane-dispatch'`.as("author_id"),
					body: sql<string>`${body}`.as("body"),
					metadata: sql<Record<string, never>>`'{}'`.as("metadata"),
					createdAt: sql<string>`${now}`.as("created_at"),
				})
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, input.orgId),
						eq(workItems.id, item.id),
						sql`${jsonRead(db, workItems.metadata, ["idleReassignment", "id"])} = ${receiptId}`,
					),
				),
		),
	]);
	if (!changed[0])
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed, is held, or is waiting for a person; assignment preserved",
		);
	return normalizeWorkItemRow(changed[0]);
}
