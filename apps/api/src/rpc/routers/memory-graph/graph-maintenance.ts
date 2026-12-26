import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { getGraphClient } from "../../../integrations/graph-db/client";
import {
	listActiveGraphProjectionMaintenanceRuns,
	requestGraphProjectionMaintenanceCancel,
} from "@tedix/db/queries/graph-projection-maintenance";
import { requireOrgId } from "../../org-scope";
import {
	restoreGraphDecisions,
	saveGraphDecisions,
} from "../../../services/graph-decision-recovery";
import {
	restoreGraphFacts,
	saveGraphFacts,
} from "../../../services/graph-fact-recovery";
import {
	compareGraphRecords,
	repairGraphRecords,
} from "../../../services/graph-record-repair";
import {
	type GraphGdsTask,
	graphGdsTaskForOrg,
	graphGdsTaskFromRun,
	startGraphGdsTask,
	validateGraphGdsMaintenanceRequest,
} from "./graph-gds-tasks";
import { toNumber } from "./graph-read-state";
import { authed, requireGraphMaintenanceAuthority } from "./policy-operations";

// =============================================================================
// GRAPH MAINTENANCE (orphan cleanup, dedup detection, stats)
// =============================================================================

export const graphMaintenance = authed.graph.maintenance
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		requireGraphMaintenanceAuthority(context);
		validateGraphGdsMaintenanceRequest(input);
		const env = context.env;
		if (!getGraphClient(env)) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Graph DB is not configured",
			);
		}
		const orgId = requireOrgId(context);
		const runCypher = async (
			query: string,
			params: Record<string, unknown>,
		): Promise<Record<string, unknown>[]> => {
			const { runCypherWithParams } =
				await import("../../../integrations/graph-db/client");
			return runCypherWithParams(env, query, params);
		};
		let orphansRemoved = 0;
		let duplicatesFound = 0;
		let gdsRefreshed = false;
		let gdsWatermark: number | null = null;
		let gdsEpoch: string | null = null;
		let task: GraphGdsTask | null = null;
		let deduplicated = false;
		let stats:
			| {
					totalNodes: number;
					totalRelationships: number;
					factCount: number;
					domainCount: number;
					tediCount: number;
					decisionCount: number;
			  }
			| undefined;
		for (const op of input.operations) {
			switch (op) {
				case "orphan_cleanup": {
					const result = await runCypher(
						`MATCH (f:Fact {orgId: $orgId}) WHERE NOT (f)-[]-() AND f.archivedAt IS NOT NULL
						 DETACH DELETE f
						 RETURN count(f) AS removed`,
						{
							orgId,
						},
					);
					orphansRemoved = toNumber(result[0]?.removed);
					if (orphansRemoved > 0) {
						const { actorId, actorType } = auditActor(context);
						await emitAuditEvent(context.db, {
							organizationId: orgId,
							actorId,
							actorType,
							action: "graph.orphan_cleanup",
							resourceType: "memory_graph",
							metadata: { orphansRemoved },
						});
					}
					break;
				}
				case "dedup_detection": {
					const result = await runCypher(
						`MATCH (f:Fact {orgId: $orgId})
						 WHERE f.id IS NOT NULL AND f.content IS NOT NULL
						 WITH f.content AS content, count(*) AS n
						 WHERE n > 1
						 RETURN sum(n * (n - 1) / 2) AS duplicates`,
						{
							orgId,
						},
					);
					duplicatesFound = toNumber(result[0]?.duplicates);
					break;
				}
				case "stats": {
					const nodeResults = await runCypher(
						`MATCH (n {orgId: $orgId})
						 RETURN labels(n)[0] AS label, count(n) AS count`,
						{
							orgId,
						},
					);
					const relResult = await runCypher(
						`MATCH (source {orgId: $orgId})-[r]->(target {orgId: $orgId})
						 RETURN count(r) AS totalRelationships`,
						{
							orgId,
						},
					);
					const labelCounts: Record<string, number> = {};
					for (const row of nodeResults) {
						const label = String(row.label ?? "unknown");
						labelCounts[label] = toNumber(row.count);
					}
					stats = {
						totalNodes: Object.values(labelCounts).reduce((s, c) => s + c, 0),
						totalRelationships: toNumber(relResult[0]?.totalRelationships),
						factCount: labelCounts.Fact ?? 0,
						domainCount: labelCounts.Domain ?? 0,
						tediCount: labelCounts.Tedi ?? 0,
						decisionCount: labelCounts.Decision ?? 0,
					};
					break;
				}
				case "reindex": {
					if (!task) {
						const started = await startGraphGdsTask(
							context,
							input.idempotencyKey!,
						);
						task = started.task;
						deduplicated = started.deduplicated;
					}
					if (task.status === "completed" && task.result) {
						gdsRefreshed = true;
						gdsWatermark = task.result.watermark;
						gdsEpoch = task.result.epoch;
					}
					break;
				}
			}
		}
		return {
			orphansRemoved,
			duplicatesFound,
			stats,
			gdsRefreshed,
			gdsWatermark,
			gdsEpoch,
			task,
			deduplicated,
		};
	});

export const graphRepairRecords = authed.graph.repairRecords
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		requireGraphMaintenanceAuthority(context);
		if (!getGraphClient(context.env)) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Graph DB is not configured",
			);
		}
		const { kind, mode, cursor, missing, extra } = input;
		const scope = {
			db: context.db,
			env: context.env,
			organizationId: requireOrgId(context),
			kind,
		};
		if (mode === "compare") {
			if (missing.length > 0 || extra.length > 0)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"A comparison takes no ids. Use mode apply to repair them.",
				);
			const { pending, ...comparison } = await compareGraphRecords({
				...scope,
				cursor,
			});
			return { comparison, repair: null, pending };
		}
		if (missing.length + extra.length === 0)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Name the missing or extra records to repair",
			);
		if (extra.some((record) => (record.edge !== null) !== (kind === "edge")))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Extra edges need their edge field, and no other kind takes one",
			);
		const { pending, ...repair } = await repairGraphRecords({
			...scope,
			missing,
			extra,
		});
		if (repair.queued.upserts.length + repair.queued.deletes.length > 0) {
			const { actorId, actorType } = auditActor(context);
			await emitAuditEvent(context.db, {
				organizationId: scope.organizationId,
				actorId,
				actorType,
				action: "graph.records_repair_queued",
				resourceType: "memory_graph",
				metadata: { kind, ...repair.queued },
			});
		}
		return { comparison: null, repair, pending };
	});

export const graphRecoverFacts = authed.graph.recoverFacts
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		requireGraphMaintenanceAuthority(context);
		const { mode, factIds, decisionIds, objectKey, sha256 } = input;
		if (!factIds === !decisionIds)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Name either factIds or decisionIds",
			);
		const organizationId = requireOrgId(context);
		const scope = { env: context.env, organizationId };
		const audit = (action: string, metadata: Record<string, JsonValue>) => {
			const { actorId, actorType } = auditActor(context);
			return emitAuditEvent(context.db, {
				organizationId,
				actorId,
				actorType,
				action,
				resourceType: "memory_graph",
				metadata,
			});
		};
		if (mode === "save") {
			if (objectKey || sha256)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Save takes only ids. Use mode restore to read a saved copy.",
				);
			if (!getGraphClient(context.env))
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Graph DB is not configured",
				);
			const save = factIds
				? await saveGraphFacts({ ...scope, factIds })
				: await saveGraphDecisions({ ...scope, decisionIds: decisionIds! });
			if (save.object?.created)
				await audit(
					factIds ? "graph.facts_saved" : "graph.decisions_saved",
					factIds
						? { ...save.object, factIds: save.found }
						: { ...save.object, decisionIds: save.found },
				);
			return { save, restore: null };
		}
		if (!objectKey || !sha256)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Name the saved copy with its objectKey and sha256",
			);
		const request = {
			...scope,
			db: context.db,
			objectKey,
			sha256,
			write: mode === "restore",
		};
		if (decisionIds) {
			const restore = await restoreGraphDecisions({ ...request, decisionIds });
			if (restore.written && restore.inserted.length > 0)
				await audit("graph.decisions_restored", {
					objectKey,
					sha256,
					decisionIds: restore.inserted,
				});
			return { save: null, restore };
		}
		const restore = await restoreGraphFacts({ ...request, factIds: factIds! });
		if (
			restore.written &&
			restore.inserted.length + restore.insertedLinks.length > 0
		)
			await audit("graph.facts_restored", {
				objectKey,
				sha256,
				factIds: restore.inserted,
				links: restore.insertedLinks.length,
			});
		return { save: null, restore };
	});

export const graphMaintenanceTaskStatus = authed.graph.maintenanceTaskStatus
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		requireGraphMaintenanceAuthority(context);
		return graphGdsTaskForOrg(context, input.taskId);
	});

export const graphMaintenanceTaskList = authed.graph.maintenanceTaskList
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context }) => {
		requireGraphMaintenanceAuthority(context);
		const runs = await listActiveGraphProjectionMaintenanceRuns(
			context.db,
			context.env.ENVIRONMENT,
			requireOrgId(context),
		);
		return {
			tasks: runs
				.filter((run) => run.operation === "gds_refresh")
				.map(graphGdsTaskFromRun),
		};
	});

export const graphMaintenanceTaskCancel = authed.graph.maintenanceTaskCancel
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		requireGraphMaintenanceAuthority(context);
		const organizationId = requireOrgId(context);
		const before = await graphGdsTaskForOrg(context, input.taskId);
		if (
			before.status === "completed" ||
			before.status === "failed" ||
			before.status === "cancelled"
		) {
			return before;
		}
		await requestGraphProjectionMaintenanceCancel(
			context.db,
			context.env.ENVIRONMENT,
			organizationId,
			input.taskId,
			"Canceled by operator",
		);
		return graphGdsTaskForOrg(context, input.taskId);
	});
