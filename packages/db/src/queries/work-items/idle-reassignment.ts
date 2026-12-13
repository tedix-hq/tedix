import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import type { RunnerRoutingPick } from "@tedix/api-contract/schemas/runner-routing";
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
import {
	coreStore,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
import { buildExternalSessionStatement } from "./factory-validation";
import {
	type WorkItem,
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
import {
	WORK_ASSIGNED_EVENT_TYPE,
	workAssignmentPayload,
} from "@tedix/db/queries/work-items/work-item-lifecycle-statements";
import { laneAgentFailures } from "./attempt-limit";
import { isReviewWork } from "./human-wait";
import { isProposalDigest } from "./proposal-digests";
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
	const refuse = (detail: string): never => {
		throw new WorkFactoryError("NOT_READY", detail);
	};
	if (!LocalExecutorSchema.safeParse(input.executor).success)
		refuse("Target executor is not a local executor");
	if (
		!LocalExecutorSchema.safeParse(input.fromExecutor).success &&
		!(input.reason === "chosen" && input.fromExecutor === "any-local")
	)
		refuse("Source executor is not eligible for this kind of reassignment");
	if (
		input.routingPick &&
		(input.reason !== "chosen" || input.routingPick.executor !== input.executor)
	)
		refuse("Routing pick does not match the chosen reassignment");
	if (input.executor === input.fromExecutor)
		refuse("Target executor is already assigned");
	// A Clef pick between the org's own runners is the move off a stranded
	// executor; only automatic idle moves must respect the capability block.
	if (
		capabilityReroute &&
		!(input.reason === "chosen" && input.routingPick) &&
		Array.isArray(block.excludedExecutors) &&
		block.excludedExecutors.includes(input.executor)
	)
		refuse("Target executor is excluded by the current capability block");
	if (!Number.isFinite(age)) refuse("Idle start time is invalid");
	if (input.minimumIdleMinutes < 1)
		refuse("Minimum idle time must be at least one minute");
	if (input.reason !== "chosen" && age < input.minimumIdleMinutes * 60_000)
		refuse(
			`Assigned executor has not been idle for ${input.minimumIdleMinutes} minutes`,
		);
	if (item.version !== input.expectedVersion)
		refuse("Work revision changed before reassignment");
	if (item.executorType !== "external_agent")
		refuse("Work is not assigned to an external agent");
	if (item.executorId !== input.fromExecutor)
		refuse("Work executor changed before reassignment");
	if (item.disposition !== "accepted") refuse("Work is not accepted");
	if (!item.projectId) refuse("Work has no project");
	if (!item.acceptanceContract) refuse("Work has no acceptance contract");
	const missingCapability = findMissingCapability(
		item.requiredCapabilities,
		capabilityKeys(input.availableCapabilities ?? []),
	);
	if (missingCapability !== undefined)
		refuse(`Target executor lacks required capability ${missingCapability}`);
	if (item.requiredAuthorities.length)
		refuse("Work requires execution authority");
	// Only fields a person set keep Work on its tool, never its wording.
	if (item.metadata?.onlyExecutor === true)
		refuse("Work requires its assigned executor (onlyExecutor)");
	if (item.metadata?.requiredExecutor || item.metadata?.executorRequirement)
		refuse(
			"Work requires its assigned executor (explicit executor requirement)",
		);
	if (
		tags.some((tag) => typeof tag === "string" && tag.startsWith("requires:"))
	)
		refuse("Work requires its assigned executor (requires: tag)");
	if (item.dispatchState !== "ready")
		refuse(`Work dispatch state is ${item.dispatchState}; expected ready`);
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
		// A routing pick is made on Work the API just derived as ready, so only a
		// live lease keeps it; settled or lapsed Attempts are not a held result.
		input.reason === "chosen"
			? sql`NOT EXISTS (SELECT 1 FROM ${workAttempts} WHERE ${workAttempts.orgId} = ${input.orgId} AND ${workAttempts.workItemId} = ${item.id}
			AND ${workAttempts.outcome} IS NULL AND (${workAttempts.expiresAt} IS NULL OR ${workAttempts.expiresAt} > ${now}))`
			: sql`NOT EXISTS (SELECT 1 FROM ${workAttempts} WHERE ${workAttempts.orgId} = ${input.orgId} AND ${workAttempts.workItemId} = ${item.id}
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
		// Informational cards do not block reassignment.
		sql`NOT EXISTS (SELECT 1 FROM ${workInteractions} WHERE ${workInteractions.orgId} = ${input.orgId} AND ${workInteractions.workItemId} = ${item.id} AND ${workInteractions.status} = 'open'
			AND (${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt} > ${now})
			AND NOT ${isProposalDigest(db)}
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
