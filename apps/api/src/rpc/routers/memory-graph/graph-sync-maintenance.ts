import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { getGraphProjectionBacklogStats } from "@tedix/db/queries/graph-projection/backlog";
import {
	acquireGraphProjectionLease,
	getGraphProjectionHighWater,
	releaseGraphProjectionLease,
	renewGraphProjectionLease,
} from "@tedix/db/queries/graph-projection/lease-cursor";
import {
	getGraphProjectionReadState,
	setGraphProjectionReadiness,
} from "@tedix/db/queries/graph-projection/readiness";
import {
	createGraphWriter,
	getGraphClient,
} from "../../../integrations/graph-db/client";
import {
	listActiveGraphProjectionMaintenanceRuns,
	requestGraphProjectionMaintenanceCancel,
} from "@tedix/db/queries/graph-projection-maintenance";
import { requireOrgId } from "../../org-scope";
import {
	GraphGdsTask,
	authed,
	graphGdsTaskForOrg,
	graphGdsTaskFromRun,
	loadGraphProjectionCertification,
	loadGraphProjectionDrain,
	loadGraphProjectionEntities,
	loadGraphProjectionSchema,
	requireGraphMaintenanceAuthority,
	resolveSyncOrgId,
	startGraphGdsTask,
	toNumber,
	validateGraphGdsMaintenanceRequest,
} from "./policy-operations";

// =============================================================================
// GOVERNED BASELINE REPAIR + STRICT OUTBOX DRAIN
// =============================================================================

export const graphSync = authed.graph.sync
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		requireGraphMaintenanceAuthority(context);
		const orgId = resolveSyncOrgId(context, input.orgId);
		const env = context.env;
		const writer = createGraphWriter(env);
		const healthy =
			(await getGraphClient(env)
				?.isHealthy()
				.catch(() => false)) ?? false;
		if (!writer || !healthy) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				writer ? "Graph DB is not healthy" : "Graph DB is not configured",
			);
		}
		const { drainGraphProjectionOrganization } =
			await loadGraphProjectionDrain();
		const {
			GRAPH_PROJECTION_REPAIR_CLEANUP_D1_QUERY_BUDGET,
			GraphProjectionRepairQueryBudgetError,
			repairGraphProjectionCore,
		} = await import("../../../services/graph-projection-repair");
		const { planPostRepairGraphProjectionDrain } =
			await import("../../../services/graph-repair-events");
		const { hydrateMemoryEntityProjectionEvent } =
			await loadGraphProjectionEntities();
		const {
			ensureGraphProjectionSchema,
			readGraphProjectionSchemaState,
			sweepGraphProjectionRepair,
		} = await loadGraphProjectionSchema();
		await ensureGraphProjectionSchema(env);
		const repairLeaseToken = crypto.randomUUID();
		const acquiredRepairLease = await acquireGraphProjectionLease(
			context.db,
			orgId,
			repairLeaseToken,
			5 * 60 * 1000,
		);
		if (!acquiredRepairLease) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Graph projection repair is already active for this organization",
			);
		}
		const baseline = await (async () => {
			try {
				// Read the generation and capture high-water only after fencing
				// ordinary drains. Everything acknowledged before this point is
				// included in the new baseline; later drains inherit the new epoch.
				const previous = await getGraphProjectionReadState(context.db, orgId);
				const startNewRepair =
					input.restart || !previous?.repairId || previous.repairPhase === null;
				const projectionEpoch = startNewRepair
					? crypto.randomUUID()
					: (previous?.projectionEpoch ?? crypto.randomUUID());
				const repairId = startNewRepair
					? crypto.randomUUID()
					: previous.repairId!;
				const startedAt = startNewRepair
					? new Date().toISOString()
					: (previous.repairStartedAt ?? new Date().toISOString());
				const highWaterSequence = startNewRepair
					? await getGraphProjectionHighWater(context.db, orgId)
					: (previous.repairHighWater ?? 0);
				const checkpoint = startNewRepair
					? {
							phase: "domains" as const,
							cursor: null,
						}
					: {
							phase: previous.repairPhase ?? ("domains" as const),
							cursor: previous.repairCursor,
						};
				await setGraphProjectionReadiness(context.db, {
					organizationId: orgId,
					state: "catching_up",
					reason: `baseline_repair:${repairId}`,
					projectionEpoch,
					gdsWatermark: startNewRepair ? 0 : undefined,
					gdsEpoch: startNewRepair ? null : undefined,
					repairId,
					repairPhase: checkpoint.phase,
					repairCursor: checkpoint.cursor,
					repairHighWater: highWaterSequence,
					repairStartedAt: startedAt,
				});
				let cleanupD1Queries = 0;
				const repair = await repairGraphProjectionCore({
					db: context.db,
					writer,
					organizationId: orgId,
					projectionEpoch,
					repairEpoch: repairId,
					checkpoint,
					pageSize: input.pageSize,
					maxPages: input.maxPages,
					beforePage: async (pageCheckpoint) => {
						if (pageCheckpoint.phase === "decision_predecessors") {
							const schema = await readGraphProjectionSchemaState(env);
							if (!schema.complete) {
								throw baseErrorConstructors.SERVICE_UNAVAILABLE({
									message: "Graph projection predecessor index is not online",
								});
							}
						}
						const renewed = await renewGraphProjectionLease(
							context.db,
							orgId,
							repairLeaseToken,
							5 * 60 * 1000,
						);
						if (!renewed) {
							throw baseErrorConstructors.CONFLICT({
								message:
									"Graph projection repair lease was lost before page mutation",
							});
						}
					},
					sweepRepair: async (epoch) => {
						await sweepGraphProjectionRepair({
							env,
							organizationId: orgId,
							repairEpoch: epoch,
							projectionEpoch,
							beforeBatch: async () => {
								if (
									cleanupD1Queries >=
									GRAPH_PROJECTION_REPAIR_CLEANUP_D1_QUERY_BUDGET
								) {
									throw new GraphProjectionRepairQueryBudgetError(
										"Graph projection repair cleanup reached its D1 query budget",
									);
								}
								cleanupD1Queries++;
								const renewed = await renewGraphProjectionLease(
									context.db,
									orgId,
									repairLeaseToken,
									5 * 60 * 1000,
								);
								if (!renewed) {
									throw baseErrorConstructors.CONFLICT({
										message:
											"Graph projection repair lease was lost during cleanup",
									});
								}
							},
						});
					},
					onCheckpoint: async (nextCheckpoint) => {
						const renewed = await renewGraphProjectionLease(
							context.db,
							orgId,
							repairLeaseToken,
							5 * 60 * 1000,
						);
						if (!renewed) {
							throw baseErrorConstructors.CONFLICT({
								message:
									"Graph projection repair lease was lost before checkpoint",
							});
						}
						await setGraphProjectionReadiness(context.db, {
							organizationId: orgId,
							state: "catching_up",
							reason:
								nextCheckpoint.phase === "complete"
									? "baseline_complete_draining_outbox"
									: `baseline_repair:${repairId}`,
							projectionEpoch,
							repairId,
							repairPhase: nextCheckpoint.phase,
							repairCursor: nextCheckpoint.cursor,
							repairHighWater: highWaterSequence,
							repairStartedAt: startedAt,
						});
					},
				});
				return {
					repair,
					repairId,
					startedAt,
					highWaterSequence,
					projectionEpoch,
				};
			} finally {
				await releaseGraphProjectionLease(context.db, orgId, repairLeaseToken);
			}
		})();
		const { repair, repairId, startedAt, highWaterSequence, projectionEpoch } =
			baseline;
		let batches = 0;
		let processed = 0;
		let blocked: string | null = null;
		const drainPlan = planPostRepairGraphProjectionDrain({
			repairComplete: repair.checkpoint.phase === "complete",
			requestedBatches: input.drainBatches,
			requestedBatchSize: input.pageSize,
		});
		if (drainPlan.maxBatches > 0) {
			for (let attempt = 0; attempt < drainPlan.maxBatches; attempt++) {
				batches++;
				const result = await drainGraphProjectionOrganization({
					db: context.db,
					writer,
					organizationId: orgId,
					projectionEpoch,
					batchSize: drainPlan.batchSize,
					extensionHydrator: hydrateMemoryEntityProjectionEvent,
				});
				processed += result.processed;
				if (result.blocked) {
					blocked = result.blocked;
					break;
				}
				if (result.processed === 0) break;
			}
		}
		let backlog = await getGraphProjectionBacklogStats(context.db, orgId);
		const drainBudgetExhausted =
			repair.checkpoint.phase === "complete" &&
			!blocked &&
			batches === drainPlan.maxBatches &&
			drainPlan.maxBatches > 0 &&
			backlog.pendingCount > 0;
		let readiness = await getGraphProjectionReadState(context.db, orgId);
		let passesGate = false;
		if (
			repair.checkpoint.phase === "complete" &&
			!blocked &&
			backlog.pendingCount === 0 &&
			backlog.cursor >= backlog.highWaterSequence
		) {
			const { certifyGraphProjection, graphProjectionReadAdmission } =
				await loadGraphProjectionCertification();
			const inspection = await certifyGraphProjection({
				db: context.db,
				env,
				organizationId: orgId,
				// The exact inventory counts every fact, edge and rationale of the
				// organization; per call it was the heaviest D1 read. Hourly matches
				// the drain workflow.
				managedCounts: "hourly",
			});
			readiness = inspection.readiness;
			backlog = inspection.backlog;
			passesGate =
				graphProjectionReadAdmission({
					inspection,
				}).allowed && inspection.parityPasses;
		}
		return {
			organizationId: orgId,
			repair: {
				id: repairId,
				phase: repair.checkpoint.phase,
				cursor: repair.checkpoint.cursor,
				highWaterSequence,
				startedAt,
				pagesProcessed: repair.pagesProcessed,
				domainsProjected: repair.domainsProjected,
				factsProjected: repair.factsProjected,
				edgesProjected: repair.edgesProjected,
				projectedByKind: repair.projectedByKind,
			},
			drain: {
				batches,
				processed,
				blocked,
				budgetExhausted: drainBudgetExhausted,
			},
			readiness,
			backlog,
			passesGate,
		};
	});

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
				ErrorCodes.INTERNAL_SERVER_ERROR,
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
					break;
				}
				case "dedup_detection": {
					const result = await runCypher(
						`MATCH (a:Fact {orgId: $orgId}), (b:Fact {orgId: $orgId})
						 WHERE a.id < b.id AND a.content = b.content
						 RETURN count(*) AS duplicates`,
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
