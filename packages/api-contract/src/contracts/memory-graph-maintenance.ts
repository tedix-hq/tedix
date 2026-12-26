import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { RelationTypeSchema } from "../schemas/memory-graph";

const GraphGdsMaintenanceTaskStatusSchema = z.enum([
	"queued",
	"running",
	"cancel_requested",
	"completed",
	"failed",
	"cancelled",
]);

const GraphGdsMaintenanceTaskSchema = z.object({
	id: z.string().min(1),
	workflowId: z.string().min(1),
	status: GraphGdsMaintenanceTaskStatusSchema,
	kind: z.literal("gds_refresh").optional(),
	createdAt: z.string(),
	startedAt: z.string().nullable().optional(),
	lastUpdatedAt: z.string(),
	pollWith: z.literal("tasks/get"),
	pollIntervalMs: z.number().int().positive(),
	result: z
		.object({
			operation: z.literal("gds_refresh"),
			organizationId: z.string(),
			watermark: z.number().int().nonnegative(),
			epoch: z.string().min(1),
		})
		.nullable(),
	error: z.string().nullable(),
});

export const GraphProjectionCoverageDiagnosticSchema = z.object({
	authority: z.literal("d1"),
	gateStatus: z.enum([
		"passing",
		"failing",
		"unavailable",
		"insufficient_data",
	]),
	passesGate: z.boolean(),
	checkedAt: z.string(),
	sampleLimit: z.number().int().positive(),
	sampleSize: z.number().int().nonnegative(),
	projectedCount: z.number().int().nonnegative(),
	missingCount: z.number().int().nonnegative(),
	staleCount: z.number().int().nonnegative(),
	overdueCount: z.number().int().nonnegative(),
	sampleCoverageRatio: z.number().min(0).max(1).nullable(),
	newestCanonicalAt: z.string().nullable(),
	newestProjectedAt: z.string().nullable(),
	maxObservedLagMs: z.number().nonnegative().nullable(),
	thresholds: z.object({
		minSampleCoverageRatio: z.number().min(0).max(1),
		maxProjectionLagMs: z.number().int().positive(),
	}),
	facts: z.array(
		z.object({
			factId: z.string(),
			canonicalUpdatedAt: z.string().nullable(),
			projectedUpdatedAt: z.string().nullable(),
			lagMs: z.number().nonnegative().nullable(),
			status: z.enum([
				"current",
				"within_lag_allowance",
				"missing_overdue",
				"stale_overdue",
			]),
		}),
	),
});

export const MemoryGraphHealthOutputSchema = z.object({
	healthy: z.boolean(),
	configured: z.boolean(),
	passesGate: z.boolean(),
	checkedAt: z.string(),
	projection: GraphProjectionCoverageDiagnosticSchema,
	edges: z.object({
		authority: z.literal("d1"),
		passesGate: z.boolean(),
		sampleSize: z.number().int().nonnegative(),
		projectedCount: z.number().int().nonnegative(),
		missingCount: z.number().int().nonnegative(),
		mismatchCount: z.number().int().nonnegative(),
		sampleCoverageRatio: z.number().min(0).max(1).nullable(),
		edges: z.array(
			z.object({
				edgeId: z.string(),
				sourceFactId: z.string(),
				targetFactId: z.string(),
				relationType: z.string(),
				status: z.enum(["current", "missing", "mismatched"]),
			}),
		),
	}),
	lifecycle: z.object({
		authority: z.literal("d1"),
		passesGate: z.boolean(),
		sampleSize: z.number().int().nonnegative(),
		projectedCount: z.number().int().nonnegative(),
		missingCount: z.number().int().nonnegative(),
		mismatchCount: z.number().int().nonnegative(),
		facts: z.array(
			z.object({
				factId: z.string(),
				canonicalValidTo: z.string().nullable(),
				projectedValidTo: z.string().nullable(),
				canonicalArchivedAt: z.string().nullable(),
				projectedArchivedAt: z.string().nullable(),
				status: z.enum(["current", "missing", "mismatched"]),
			}),
		),
	}),
	managedCounts: z.object({
		authority: z.literal("d1"),
		passesGate: z.boolean(),
		canonical: z.record(z.string(), z.number().int().nonnegative()),
		projected: z.record(z.string(), z.number().int().nonnegative()),
		mismatches: z.array(
			z.object({
				kind: z.string(),
				canonicalCount: z.number().int().nonnegative(),
				projectedCount: z.number().int().nonnegative(),
				delta: z.number().int(),
			}),
		),
	}),
	schema: z.object({
		version: z.string(),
		constraints: z.array(z.string()),
		complete: z.boolean(),
	}),
	readiness: z
		.object({
			state: z.enum(["disabled", "catching_up", "ready", "degraded"]),
			reason: z.string().nullable(),
			persistedWatermark: z.number().int().nonnegative(),
			gdsWatermark: z.number().int().nonnegative(),
			projectionEpoch: z.string().nullable(),
			gdsEpoch: z.string().nullable(),
			nodeMismatchCount: z.number().int().nonnegative().nullable(),
			edgeMismatchCount: z.number().int().nonnegative().nullable(),
			lifecycleMismatchCount: z.number().int().nonnegative().nullable(),
			repairId: z.string().nullable(),
			repairPhase: z
				.enum([
					"domains",
					"facts",
					"edges",
					"tedis",
					"decisions",
					"decision_predecessors",
					"knowledge_entries",
					"skills",
					"tedi_expertise",
					"capabilities",
					"capability_links",
					"entities",
					"entity_resolutions",
					"projects",
					"work_items",
					"work_item_sources",
					"sweep",
					"complete",
				])
				.nullable(),
			repairCursor: z.string().nullable(),
			repairHighWater: z.number().int().nonnegative().nullable(),
			repairStartedAt: z.string().nullable(),
			lastCertifiedAt: z.string().nullable(),
		})
		.nullable(),
	backlog: z.object({
		cursor: z.number().int().nonnegative(),
		highWaterSequence: z.number().int().nonnegative(),
		pendingCount: z.number().int().nonnegative(),
		retryCount: z.number().int().nonnegative(),
		poisonedCount: z.number().int().nonnegative(),
		oldestPendingAt: z.string().nullable(),
	}),
	latestGdsRun: z
		.object({
			id: z.string(),
			status: GraphGdsMaintenanceTaskStatusSchema,
			createdAt: z.string(),
			startedAt: z.string().nullable(),
			completedAt: z.string().nullable(),
			error: z.string().nullable(),
		})
		.nullable()
		.describe("Newest GDS refresh of this organization, finished or not."),
});

export const MemoryGraphSyncDrainOutputSchema = z.object({
	batches: z.number().int().nonnegative(),
	processed: z.number().int().nonnegative(),
	blocked: z.string().nullable(),
	budgetExhausted: z.boolean(),
});

const GRAPH_RECORD_KINDS = [
	"fact",
	"edge",
	"domain",
	"tedi",
	"decision",
	"knowledge_entry",
	"skill",
	"capability",
	"entity",
] as const;

/** One call lists or repairs at most this many records. */
const GRAPH_RECORD_LIMIT = 200;

const GraphRecordSchema = z.object({
	id: z.string().min(1).max(500),
	createdAt: z.string().nullable().default(null),
	edge: z
		.object({
			sourceFactId: z.string().min(1).max(500),
			targetFactId: z.string().min(1).max(500),
			relationType: RelationTypeSchema,
		})
		.nullable()
		.default(null)
		.describe("Set for edges only."),
});

const GraphFactRecoveryTotalsSchema = z
	.object({
		before: z.number().int().nonnegative(),
		after: z.number().int().nonnegative(),
	})
	.describe("The organization's total in the main database.");

const GraphFactLinkSchema = z.object({
	id: z.string(),
	sourceFactId: z.string(),
	targetFactId: z.string(),
	relationType: RelationTypeSchema,
});

const GRAPH_FACT_REFUSALS = [
	"not_in_saved_copy",
	"id_in_use",
	"value_not_accepted",
	"tedi_missing",
	"domain_missing",
	"link_mismatch",
] as const;

const GraphRecordCursorSchema = z.object({
	side: z.enum(["canonical", "graph"]),
	after: z.string().max(2_000).nullable(),
});

export const memoryGraphMaintenance = {
	/** Graph DB health check */
	health: oc
		.route({
			description:
				"Check whether the graph database is reachable and healthy, with the newest GDS refresh run and its error.",
			method: "GET",
			path: "/memory/graph/health",
			tags: ["memory-graph"],
			mcp: {
				tool: "get_graph_database_health",
				renameFrom: "graph_health",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.output(MemoryGraphHealthOutputSchema),

	/** Resume or restart the governed baseline repair, then drain its strict outbox prefix. */
	sync: oc
		.route({
			description:
				"Resume or restart the governed graph baseline repair and drain its outbox in order.",
			method: "POST",
			path: "/memory/graph/sync",
			tags: ["memory-graph"],
			mcp: {
				tool: "sync_memory_graph",
				renameFrom: "graph_sync",
				endpointScope: true,
				kind: "destructive",
				scope: "mcp:memory.admin",
			},
		})
		.input(
			z.object({
				orgId: z.string().uuid().optional(),
				pageSize: z.number().int().min(1).max(500).default(500),
				maxPages: z.number().int().min(1).max(50).default(10),
				drainBatches: z.number().int().min(1).max(20).default(5),
				restart: z.boolean().default(false),
			}),
		)
		.output(
			z.object({
				organizationId: z.string(),
				repair: z.object({
					id: z.string(),
					phase: z.enum([
						"domains",
						"facts",
						"edges",
						"tedis",
						"decisions",
						"decision_predecessors",
						"knowledge_entries",
						"skills",
						"tedi_expertise",
						"capabilities",
						"capability_links",
						"entities",
						"entity_resolutions",
						"projects",
						"work_items",
						"work_item_sources",
						"sweep",
						"complete",
					]),
					cursor: z.string().nullable(),
					highWaterSequence: z.number().int().nonnegative(),
					startedAt: z.string(),
					pagesProcessed: z.number().int().nonnegative(),
					domainsProjected: z.number().int().nonnegative(),
					factsProjected: z.number().int().nonnegative(),
					edgesProjected: z.number().int().nonnegative(),
					projectedByKind: z.record(z.string(), z.number().int().nonnegative()),
				}),
				drain: MemoryGraphSyncDrainOutputSchema,
				readiness: MemoryGraphHealthOutputSchema.shape.readiness,
				backlog: MemoryGraphHealthOutputSchema.shape.backlog,
				passesGate: z.boolean(),
			}),
		),

	/** Graph maintenance operations (orphan cleanup, dedup detection, stats) */
	maintenance: oc
		.route({
			description:
				"Run selected graph maintenance operations, including orphan cleanup, duplicate detection, statistics, or reindexing.",
			method: "POST",
			path: "/memory/graph/maintenance",
			tags: ["memory-graph"],
			mcp: {
				tool: "run_graph_maintenance",
				renameFrom: "graph_maintenance",
				endpointScope: true,
				kind: "destructive",
				scope: "mcp:memory.admin",
			},
		})
		.input(
			z.object({
				operations: z
					.array(
						z.enum(["orphan_cleanup", "dedup_detection", "stats", "reindex"]),
					)
					.default(["stats"]),
				idempotencyKey: z
					.string()
					.min(8)
					.max(200)
					.optional()
					.describe(
						"Caller-stable key for duplicate-safe asynchronous GDS refresh dispatch",
					),
			}),
		)
		.output(
			z.object({
				orphansRemoved: z.number(),
				duplicatesFound: z.number(),
				gdsRefreshed: z.boolean(),
				gdsWatermark: z.number().int().nonnegative().nullable(),
				gdsEpoch: z.string().nullable(),
				task: GraphGdsMaintenanceTaskSchema.nullable(),
				deduplicated: z.boolean(),
				stats: z
					.object({
						totalNodes: z.number(),
						totalRelationships: z.number(),
						factCount: z.number(),
						domainCount: z.number(),
						tediCount: z.number(),
						decisionCount: z.number(),
					})
					.optional(),
			}),
		),
	/** Compare single records with the canonical store, or repair named ones. */
	repairRecords: oc
		.route({
			description:
				"Compare one kind of memory graph record with the canonical store and list the ids that are missing from the graph or extra in it, or queue a repair for named ids. Compare changes nothing; call it again with nextCursor until that is null. Apply takes ids from a comparison, checks each one again and queues normal graph updates; it never rebuilds the graph or changes a canonical record.",
			method: "POST",
			path: "/memory/graph/records/repair",
			tags: ["memory-graph"],
			mcp: {
				tool: "repair_memory_graph_records",
				endpointScope: true,
				kind: "destructive",
				scope: "mcp:memory.admin",
			},
		})
		.input(
			z.object({
				kind: z.enum(GRAPH_RECORD_KINDS),
				mode: z.enum(["compare", "apply"]).default("compare"),
				cursor: GraphRecordCursorSchema.optional().describe(
					"Compare only: nextCursor from the previous call.",
				),
				missing: z
					.array(z.string().min(1).max(500))
					.max(GRAPH_RECORD_LIMIT)
					.default([])
					.describe("Apply only: canonical ids to add to the graph."),
				extra: z
					.array(GraphRecordSchema)
					.max(GRAPH_RECORD_LIMIT)
					.default([])
					.describe(
						"Apply only: records to remove from the graph, as listed by a comparison. An edge needs its edge field.",
					),
			}),
		)
		.output(
			z.object({
				comparison: z
					.object({
						missing: z.array(GraphRecordSchema),
						extra: z.array(GraphRecordSchema),
						scanned: z.object({
							canonical: z.number().int().nonnegative(),
							graph: z.number().int().nonnegative(),
						}),
						nextCursor: GraphRecordCursorSchema.nullable(),
					})
					.nullable(),
				repair: z
					.object({
						queued: z.object({
							upserts: z.array(z.string()),
							deletes: z.array(z.string()),
						}),
						unchanged: z
							.array(z.string())
							.describe("Ids that no longer differ, so nothing was queued."),
					})
					.nullable(),
				pending: z
					.array(z.string())
					.describe(
						"Ids left out because a normal graph update for them is still waiting.",
					),
			}),
		),
	/** Copy records that only the graph holds to a private file, and insert them back. */
	recoverFacts: oc
		.route({
			description:
				"Save named facts or decisions from the memory graph with all their links to a private file, or put saved ones back in the main database. Name factIds or decisionIds, not both. Save changes no database and returns the file's object key and SHA-256. Preview and restore take that key, its SHA-256 and the exact ids: preview runs every check and writes nothing, restore inserts the records with their original id, date and owner. For facts it then inserts the links between facts that both exist. A decision keeps its links to facts in its evidence, and the graph works out its link to the previous decision again. Nothing existing in the main database is overwritten or removed, and each refused id is returned with its reason. Record text is never returned.",
			method: "POST",
			path: "/memory/graph/facts/recover",
			tags: ["memory-graph"],
			mcp: {
				tool: "recover_memory_graph_facts",
				endpointScope: true,
				kind: "destructive",
				scope: "mcp:memory.admin",
			},
		})
		.input(
			z.object({
				mode: z.enum(["save", "preview", "restore"]),
				factIds: z
					.array(z.string().min(1).max(500))
					.min(1)
					.max(GRAPH_RECORD_LIMIT)
					.optional(),
				decisionIds: z
					.array(z.string().min(1).max(500))
					.min(1)
					.max(GRAPH_RECORD_LIMIT)
					.optional(),
				objectKey: z
					.string()
					.max(1_000)
					.optional()
					.describe("Preview and restore only: the key returned by save."),
				sha256: z
					.string()
					.regex(/^[0-9a-f]{64}$/)
					.optional()
					.describe("Preview and restore only: the SHA-256 returned by save."),
			}),
		)
		.output(
			z.object({
				save: z
					.object({
						object: z
							.object({
								key: z.string(),
								sha256: z.string(),
								bytes: z.number().int().positive(),
								created: z
									.boolean()
									.describe("False when the same copy was already saved."),
							})
							.nullable()
							.describe("Null when the graph holds none of the ids."),
						found: z.array(z.string()),
						notFound: z.array(z.string()),
						relationshipCounts: z.record(
							z.string(),
							z.number().int().nonnegative(),
						),
						emptyProperties: z
							.record(z.string(), z.number().int().positive())
							.describe(
								"How many of the found records have no value, by property.",
							),
					})
					.nullable(),
				restore: z
					.object({
						written: z
							.boolean()
							.describe(
								"False for a preview: inserted and after then say what a restore would do.",
							),
						facts: GraphFactRecoveryTotalsSchema.optional(),
						links: GraphFactRecoveryTotalsSchema.optional(),
						decisions: GraphFactRecoveryTotalsSchema.optional(),
						inserted: z.array(z.string()),
						alreadyPresent: z.array(z.string()),
						refused: z.array(
							z.object({
								id: z.string(),
								reason: z.enum(GRAPH_FACT_REFUSALS),
								detail: z
									.string()
									.nullable()
									.describe(
										"The missing tedi or domain id, or the name of the property or link.",
									),
							}),
						),
						insertedLinks: z.array(GraphFactLinkSchema),
						alreadyPresentLinks: z.array(GraphFactLinkSchema),
						refusedLinks: z.array(
							GraphFactLinkSchema.extend({
								reason: z.enum(["fact_missing", "id_in_use"]),
							}),
						),
						notSaved: z
							.record(z.string(), z.string().nullable())
							.describe(
								"Fields the graph never stored, with the value each inserted record gets.",
							),
					})
					.nullable(),
			}),
		),
	maintenanceTaskStatus: oc
		.route({
			description:
				"Read the status of a graph data science refresh task by ID.",
			method: "GET",
			path: "/memory/graph/maintenance/task/status",
			tags: ["memory-graph"],
			mcp: {
				hidden: true,
				retired: true,
				tool: "get_graph_gds_refresh_task",
				endpointScope: true,
				kind: "read",
				scope: "mcp:memory.admin",
			},
		})
		.input(z.object({ taskId: z.string().min(1) }))
		.output(GraphGdsMaintenanceTaskSchema),
	maintenanceTaskList: oc
		.route({
			description: "List graph data science refresh tasks and their status.",
			method: "GET",
			path: "/memory/graph/maintenance/task/list",
			tags: ["memory-graph"],
			mcp: {
				tool: "list_graph_gds_refresh_tasks",
				renameFrom: "graph_maintenance_task_list",
				endpointScope: true,
				scope: "mcp:memory.admin",
			},
		})
		.input(z.object({}))
		.output(z.object({ tasks: z.array(GraphGdsMaintenanceTaskSchema) })),
	maintenanceTaskCancel: oc
		.route({
			description: "Cancel a graph data science refresh task by ID.",
			method: "POST",
			path: "/memory/graph/maintenance/task/cancel",
			tags: ["memory-graph"],
			mcp: {
				hidden: true,
				retired: true,
				tool: "cancel_graph_gds_refresh_task",
				endpointScope: true,
				kind: "destructive",
				scope: "mcp:memory.admin",
			},
		})
		.input(z.object({ taskId: z.string().min(1) }))
		.output(GraphGdsMaintenanceTaskSchema),
};
