import { announceApprovalChange } from "../core-store/work-change";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { ResolveApprovalRequestParams } from "./approvals/resolution-cas";
import {
	recordApprovalCardCreation,
	runtimePolicyResolutionGate,
} from "./approval-internals";
import { recordDecisionResolutionEdges } from "./decision-graph-writers/card-resolution";
import {
	type AnyColumn,
	and,
	desc,
	eq,
	getColumns,
	gt,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../client";
import type { ApprovalStatus, TediApprovalRequest } from "../schema/approvals";
import { apps } from "../schema-pg/tables/access";
import { appTools } from "../schema-pg/tables/apps";
import { tediApprovalRequests } from "../schema-pg/tables/tedis";
import { pgTextArray } from "../core-store/pg-sql";

const {
	sequence: _sequence,
	workItemId: _workItemId,
	executionStatus: _executionStatus,
	executionDismissedAt: _executionDismissedAt,
	consumedAt: _consumedAt,
	delegatedOwnerId: _delegatedOwnerId,
	...storedColumns
} = getColumns(tediApprovalRequests);

const payloadAppId = sql`${tediApprovalRequests.payload} ->> 'appId'`;

export async function supersedeToolReviewApprovals(
	db: DbClient,
	input: { organizationId: string; appId: string },
) {
	return db
		.update(tediApprovalRequests)
		.set({
			status: "cancelled",
			resolvedAt: new Date().toISOString(),
			resolution:
				"Superseded: no upstream tools remain pending. See tool review history for release approvals.",
		})
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.actionType, "mcp.tool_catalog_change"),
				eq(tediApprovalRequests.status, "pending"),
				sql`${payloadAppId} = ${input.appId}`,
				sql`not exists (select 1 from ${appTools} where ${appTools.appId} = ${input.appId} and ${appTools.reviewState} = 'pending')`,
			),
		)
		.returning(storedColumns);
}

/** The open review card for an app's held upstream tool changes, if any. */
export async function getPendingToolReviewApprovalId(
	db: DbClient,
	input: { organizationId: string; appId: string },
): Promise<string | null> {
	const [row] = await db
		.select({ id: tediApprovalRequests.id })
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.actionType, "mcp.tool_catalog_change"),
				eq(tediApprovalRequests.status, "pending"),
				sql`${payloadAppId} = ${input.appId}`,
			),
		)
		.orderBy(desc(tediApprovalRequests.createdAt))
		.limit(1);
	return row?.id ?? null;
}

/** Snapshot, re-batch and replace the app's queue in one batch. */
export async function reconcileToolReviewApproval(
	db: DbClient,
	input: {
		organizationId: string;
		appId: string;
		appName: string;
		tediId: string;
		createdAt: string;
		expiresAt: string;
	},
) {
	const id = crypto.randomUUID();
	const batchId = crypto.randomUUID();
	const ownedApp = sql`exists (select 1 from ${apps} where ${apps.id} = ${input.appId} and ${apps.organizationId} = ${input.organizationId})`;
	const pending = sql`pending.app_id = ${input.appId} and pending.review_state = 'pending'`;
	const count = sql<number>`(select count(*) from ${appTools} pending where ${pending})`;
	const [, , created] = await db.batch([
		db
			.update(appTools)
			.set({ reviewBatchId: batchId })
			.where(
				and(
					eq(appTools.appId, input.appId),
					eq(appTools.reviewState, "pending"),
					ownedApp,
				),
			),
		db
			.update(tediApprovalRequests)
			.set({
				status: "cancelled",
				resolvedAt: input.createdAt,
				resolution:
					"Superseded: upstream tools changed. Review the latest card; no tools were approved.",
				payload: sql`${tediApprovalRequests.payload} || jsonb_build_object('supersededBy', case when ${count} > 0 then ${id}::text else null end)`,
			})
			.where(
				and(
					eq(tediApprovalRequests.orgId, input.organizationId),
					eq(tediApprovalRequests.actionType, "mcp.tool_catalog_change"),
					eq(tediApprovalRequests.status, "pending"),
					sql`${payloadAppId} = ${input.appId}`,
					ownedApp,
				),
			),
		db
			.insert(tediApprovalRequests)
			.select(
				db
					.select({
						id: sql<string>`${id}`.as("id"),
						tediId: sql<string>`${input.tediId}`.as("tedi_id"),
						orgId: apps.organizationId,
						actionType: sql<string>`'mcp.tool_catalog_change'`.as(
							"action_type",
						),
						description:
							sql<string>`'Review ' || ${count} || ' upstream tool change' || case when ${count} = 1 then '' else 's' end || ' for ' || ${input.appName}`.as(
								"description",
							),
						payload: sql<
							Record<string, JsonValue>
						>`jsonb_build_object('kind', 'mcp_tool_catalog_change', 'appId', ${input.appId}::text, 'reviewBatchId', ${batchId}::text, 'expectedCount', ${count}, 'changes', (select coalesce(jsonb_agg(jsonb_build_object('rowId', pending.id, 'toolId', pending.tool_id, 'schemaSourceHash', coalesce(pending.review_pending->>'schemaSourceHash', pending.schema_source_hash), 'diff', pending.review_diff)), '[]'::jsonb) from ${appTools} pending where ${pending}))`.as(
							"payload",
						),
						status: sql<ApprovalStatus>`'pending'`.as("status"),
						createdAt: sql<string>`${input.createdAt}`.as("created_at"),
						expiresAt: sql<string>`${input.expiresAt}`.as("expires_at"),
					})
					.from(apps)
					.where(
						and(
							eq(apps.id, input.appId),
							eq(apps.organizationId, input.organizationId),
							sql`${count} > 0`,
						),
					),
			)
			.returning(storedColumns),
	]);
	if (created[0]) await recordApprovalCardCreation(db, created[0]);
	announceApprovalChange(input.organizationId);
	return created;
}

/**
 * Copy a held upstream definition onto the row being approved. Rows without
 * one (new tools) already carry their reviewed definition and keep it.
 */
function approvedPendingDefinition() {
	const field = (
		column: AnyColumn,
		key: string,
		kind: "text" | "json" = "text",
	) => {
		const path = sql.raw(`'${pgTextArray([key]).replaceAll("'", "''")}'`);
		return sql`case when ${appTools.reviewPending} is null then ${column} else ${appTools.reviewPending} ${kind === "json" ? sql`#>` : sql`#>>`} ${path}::text[] end`;
	};
	return {
		toolTypeId: field(appTools.toolTypeId, "toolTypeId"),
		config: field(appTools.config, "config", "json"),
		inputSchema: field(appTools.inputSchema, "inputSchema", "json"),
		outputSchema: field(appTools.outputSchema, "outputSchema", "json"),
		title: field(appTools.title, "title"),
		description: field(appTools.description, "description"),
		icons: field(appTools.icons, "icons", "json"),
		executionTaskSupport: field(
			appTools.executionTaskSupport,
			"executionTaskSupport",
		),
		annotations: field(appTools.annotations, "annotations", "json"),
		writeCapability: field(appTools.writeCapability, "writeCapability"),
		meta: field(appTools.meta, "meta", "json"),
		schemaDialect: field(appTools.schemaDialect, "schemaDialect"),
		schemaSource: field(appTools.schemaSource, "schemaSource"),
		schemaSourceRef: field(appTools.schemaSourceRef, "schemaSourceRef"),
		schemaSourceHash: field(appTools.schemaSourceHash, "schemaSourceHash"),
		schemaSyncedAt: field(appTools.schemaSyncedAt, "schemaSyncedAt"),
	};
}

/** Resolve and activate one exact upstream-definition batch atomically. */
export async function resolveToolCatalogApprovalRequest(
	db: DbClient,
	id: string,
	params: Omit<ResolveApprovalRequestParams, "status"> & {
		status: "approved";
	},
): Promise<TediApprovalRequest | undefined> {
	const resolvedAt = new Date().toISOString();
	const policyGate = await runtimePolicyResolutionGate(
		db,
		id,
		params,
		resolvedAt,
	);
	if (!policyGate.allowed) return policyGate.pending;
	const payload = tediApprovalRequests.payload;
	const payloadBatchId = sql`${payload} ->> 'reviewBatchId'`;
	// Guarded so a non-numeric value never reaches the numeric cast.
	const expectedCount = sql`CASE WHEN jsonb_typeof(${payload} -> 'expectedCount') = 'number' THEN (${payload} ->> 'expectedCount')::numeric END`;
	const policyRevision = JSON.stringify(policyGate.policyRevision!);
	if (policyRevision === undefined)
		throw new Error("JSON values must be serializable");
	const basePayload = params.payload
		? sql`${JSON.stringify(params.payload)}::text::jsonb`
		: payload;
	const resolutionStatement = db
		.update(tediApprovalRequests)
		.set({
			status: "approved",
			resolvedBy: params.resolvedBy,
			resolvedAt,
			resolution: params.resolution ?? null,
			payload: sql`jsonb_set(coalesce(${basePayload}, '{}'::jsonb), ${pgTextArray(["approvalPolicyRevision"])}::text[], ${policyRevision}::text::jsonb, true)`,
		})
		.where(
			and(
				eq(tediApprovalRequests.id, id),
				eq(tediApprovalRequests.status, "pending"),
				eq(tediApprovalRequests.actionType, "mcp.tool_catalog_change"),
				...policyGate.conditions,
				gt(tediApprovalRequests.expiresAt, resolvedAt),
				sql`jsonb_typeof(${payload} -> 'appId') = 'string'`,
				sql`jsonb_typeof(${payload} -> 'reviewBatchId') = 'string'`,
				sql`jsonb_typeof(${payload} -> 'expectedCount') = 'number' AND ${expectedCount} = trunc(${expectedCount})`,
				sql`${expectedCount} > 0`,
				sql`exists (
					select 1 from ${apps}
					where ${apps.id} = ${payloadAppId}
						and ${apps.organizationId} = ${tediApprovalRequests.orgId}
				)`,
				sql`(
					select count(*) from ${appTools} pending
					where pending.app_id = ${payloadAppId}
						and pending.review_state = 'pending'
				) = ${expectedCount}`,
				sql`not exists (
					select 1 from ${appTools} pending
					where pending.app_id = ${payloadAppId}
						and pending.review_state = 'pending'
						and (pending.review_batch_id IS DISTINCT FROM ${payloadBatchId}
							or not exists (select 1 from jsonb_array_elements(CASE WHEN jsonb_typeof(${payload}->'changes')='array' THEN ${payload}->'changes' ELSE '[]'::jsonb END) change(value)
								where change.value->>'rowId' = pending.id
									and change.value->>'schemaSourceHash' = coalesce(pending.review_pending->>'schemaSourceHash', pending.schema_source_hash)))
				)`,
			),
		)
		.returning(storedColumns);
	const [resolvedRows] = await db.batch([
		resolutionStatement,
		db
			.update(appTools)
			.set({
				...approvedPendingDefinition(),
				reviewState: "live",
				reviewDiff: null,
				reviewBatchId: null,
				reviewPending: null,
				updatedAt: resolvedAt,
			})
			.where(
				and(
					eq(appTools.reviewState, "pending"),
					sql`${appTools.appId} = (select approved.payload ->> 'appId' from ${tediApprovalRequests} approved where approved.id = ${id} and approved.status = 'approved' and approved.resolved_at = ${resolvedAt})`,
					sql`${appTools.reviewBatchId} = (select approved.payload ->> 'reviewBatchId' from ${tediApprovalRequests} approved where approved.id = ${id} and approved.status = 'approved' and approved.resolved_at = ${resolvedAt})`,
				),
			)
			.returning({ id: appTools.id }),
	]);
	const resolved = resolvedRows[0];
	if (resolved) announceApprovalChange(resolved.orgId);
	if (resolved)
		await recordDecisionResolutionEdges(db, {
			orgId: resolved.orgId,
			cardId: `approval:${resolved.id}`,
			decisionId: resolved.id,
			workItemId: null,
			occurredAt: resolvedAt,
			source: "approval_resolution",
			evidenceRef: `approval:${resolved.id}`,
			note: resolved.resolution ?? `approved: ${resolved.description}`,
		});
	return resolved;
}
