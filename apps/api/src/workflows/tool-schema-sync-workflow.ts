import { listMcpInventoryApps } from "@tedix/db/queries/mcp-subscription-targets";
/**
 * ToolSchemaSyncWorkflow
 *
 * Durable write path for regenerating app_tools input/output schemas from
 * source contracts. Intended to be triggered by Tedix admin MCP tools.
 *
 * Running the whole projection inside a single `step.do` walks every oRPC
 * contract in one allocation and exhausts the Worker memory limit for an
 * unscoped run. It runs as:
 *
 *   1. one cheap planning step that freezes the ordered work list (and, for a
 *      projection, the globally collision-resolved tool id map). An applied
 *      projection is incremental by default: it plans only endpoints whose
 *      stored contract hash differs from the deployed contract, so a deploy
 *      that changed no contract plans zero batches,
 *   2. one durable step per bounded batch, and
 *   3. a single subscriber notification + aggregate cache purge, reached only
 *      after every batch has succeeded.
 *
 * Resume: `step.do` results are engine-persisted under their step name, so a
 * failed batch is retried on its own and every completed batch replays from
 * cache instead of re-running. That covers the failure this workflow actually
 * hit (a mid-run memory kill and its retries) as well as a Durable Object reset
 * from a deploy landing mid-instance.
 */

import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import type { ToolSchemaSyncInput } from "@tedix/api-contract/contracts/tool-schema-sync";

import {
	emptyBatchAggregate,
	mergeSyncBatchReport,
	remainingWriteBudget,
	splitIntoSyncBatches,
	syncBatchStepName,
	toBatchReport,
	TOOL_SCHEMA_SYNC_BATCH_SIZE,
	type ToolSchemaSyncBatchAggregate,
	type ToolSchemaSyncBatchReport,
} from "./tool-schema-sync-batching";
import { releaseIsSuperseded } from "./tool-schema-sync-release";
import { coreDb } from "@tedix/db/core-store/scope";
import { withCoreStoreSteps } from "./core-store-step";

interface FrozenPlan {
	appId: string;
	/** Endpoint paths (projection) or stored tool ids (schema mode). */
	keys: string[];
	/** Projection only: endpointPath -> collision-resolved tool id. */
	toolIds?: Record<string, string>;
	/** Incremental projection: endpoints left out because their hash matched. */
	unchanged?: number;
	/** Incremental projection: endpoints whose schemas cannot be generated. */
	unsupported?: string[];
	/** A newer release already runs; this instance syncs nothing. */
	supersededBy?: string;
}

type ToolSchemaSyncWorkflowInput = ToolSchemaSyncInput & {
	/** Operator-only payload, sent directly through the existing Workflow binding. */
	kind?: "publish_tool_metadata";
	expectedMigration?: { id: number; name: string };
	/**
	 * Release commit the caller just deployed. An instance started right after
	 * promotion can still run on the previous Worker version; that version
	 * plans with the old contracts, finds nothing changed and leaves the new
	 * schemas unsynced. Steps refuse (and retry) until they run this commit,
	 * or stop as superseded once a newer release has replaced it.
	 */
	releaseSha?: string;
};

const RELEASE_STEP_RETRIES = {
	limit: 6,
	delay: "5 seconds",
	backoff: "exponential",
} as const;

export class ToolSchemaSyncWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	ToolSchemaSyncWorkflowInput
> {
	async run(
		event: WorkflowEvent<ToolSchemaSyncWorkflowInput>,
		step: WorkflowStep,
	) {
		step = withCoreStoreSteps(this.env, step);
		// Opened inside each step: step callbacks run without run()'s scope, and
		// withCoreStoreSteps gives each one its own core client.
		const db = () => coreDb(this.env);
		if (event.payload.kind === "publish_tool_metadata") {
			const expected = event.payload.expectedMigration;
			// apply:false is a compatibility fence: an older deployed workflow can
			// only preview this payload, never project old contracts after migration.
			if (
				event.payload.apply !== false ||
				event.payload.mode !== "schema" ||
				!expected ||
				!Number.isSafeInteger(expected.id) ||
				expected.id < 1 ||
				typeof expected.name !== "string" ||
				!expected.name
			) {
				throw new Error("Invalid migration publication request");
			}
			return step.do(
				"publish migrated tool metadata",
				{ retries: { limit: 1, delay: "2 seconds" }, timeout: "15 seconds" },
				async () => {
					const { reconcileToolMetadataPublication } =
						await import("../services/tool-metadata-publication");
					const result = await reconcileToolMetadataPublication(
						db(),
						this.env,
						{
							changed: false,
							reconcileRelease: true,
							expectedMigration: expected,
						},
					);
					return { publicationProtocol: 1, schemaWrites: 0, ...result };
				},
			);
		}
		const payload: ToolSchemaSyncInput = {
			...event.payload,
			apply: event.payload.apply ?? true,
		};
		const mode = payload.mode ?? "schema";
		const source = payload.source ?? "rpc";
		const target = payload.target ?? "both";
		const apply = payload.apply ?? true;
		const releaseSha = event.payload.releaseSha;
		if (releaseSha !== undefined && !/^[a-f0-9]{40}$/.test(releaseSha)) {
			throw new Error("Invalid tool schema sync release");
		}
		// Returns the newer release this Worker runs when an overlapping Ship
		// already replaced releaseSha; that Ship runs its own sync. Throws (and
		// the step retries) while this Worker may still be the previous release.
		const supersedingRelease = async (): Promise<string | undefined> => {
			if (releaseSha === undefined || this.env.GIT_SHA === releaseSha) return;
			const runningSha = this.env.GIT_SHA;
			if (
				await releaseIsSuperseded({
					releaseSha,
					runningSha,
					repository: this.env.RELEASE_REPOSITORY,
					versionUploadedAt: this.env.CF_VERSION_METADATA?.timestamp,
					instanceCreatedAt: event.timestamp,
				})
			) {
				console.info("tool_schema_sync_superseded", { releaseSha, runningSha });
				return runningSha;
			}
			throw new Error(
				`Tool schema sync waits for release ${releaseSha}; this Worker runs ${runningSha || "an unknown release"}`,
			);
		};

		// Freezing the plan in a cached step is what makes the batch boundaries
		// deterministic for the life of the instance: a deploy that lands
		// mid-instance and adds a contract cannot shift which endpoints belong to
		// batch N, because every later batch slices this cached list.
		const planJson = await step.do(
			"plan tool schema sync",
			{
				retries: releaseSha
					? RELEASE_STEP_RETRIES
					: { limit: 3, delay: "5 seconds" },
				timeout: "2 minutes",
			},
			async () => {
				const supersededBy = await supersedingRelease();
				// The sync service intentionally walks every oRPC contract. Loading it
				// only for this workflow keeps that schema graph out of Worker startup.
				const {
					planIncrementalToolSchemaSyncProjection,
					planToolSchemaSyncProjection,
					planToolSchemaSyncRows,
				} = await import("../services/tool-schema-sync-plan");
				const { resolveTedixAdminAppId } =
					await import("../services/tool-projection-sync");
				// An empty plan: no batches, no prune and no publication.
				if (supersededBy) {
					return JSON.stringify({
						appId: payload.appId ?? (await resolveTedixAdminAppId(db())),
						keys: [],
						toolIds: {},
						supersededBy,
					} satisfies FrozenPlan);
				}
				if (mode === "projection" && apply && payload.incremental !== false) {
					const plan = await planIncrementalToolSchemaSyncProjection(
						db(),
						payload,
						await resolveTedixAdminAppId(db()),
					);
					return JSON.stringify({
						appId: plan.appId,
						keys: plan.endpoints,
						toolIds: plan.toolIds,
						unchanged: plan.unchanged,
						unsupported: plan.unsupported,
					} satisfies FrozenPlan);
				}
				if (mode === "projection") {
					const plan = planToolSchemaSyncProjection(
						payload,
						await resolveTedixAdminAppId(db()),
					);
					return JSON.stringify({
						appId: plan.appId,
						keys: plan.endpoints,
						toolIds: plan.toolIds,
					} satisfies FrozenPlan);
				}
				const plan = await planToolSchemaSyncRows(db(), payload);
				return JSON.stringify({
					appId: plan.appId,
					keys: plan.toolIds,
				} satisfies FrozenPlan);
			},
		);
		const plan = JSON.parse(planJson) as FrozenPlan;
		const batches = splitIntoSyncBatches(
			plan.keys,
			TOOL_SCHEMA_SYNC_BATCH_SIZE,
		);

		let aggregate: ToolSchemaSyncBatchAggregate = emptyBatchAggregate({
			appId: plan.appId,
			mode,
			source,
			target,
			apply,
			batchCount: batches.length,
			batchSize: TOOL_SCHEMA_SYNC_BATCH_SIZE,
		});

		let supersededBy = plan.supersededBy;
		for (let index = 0; index < batches.length; index++) {
			const batch = batches[index];
			if (!batch) continue;
			const limit = remainingWriteBudget(payload.limit, aggregate.planned);
			const reportJson = await step.do(
				syncBatchStepName(index, batch),
				{
					retries: {
						limit: 3,
						delay: "10 seconds",
						backoff: "exponential",
					},
					timeout: "5 minutes",
				},
				async () => {
					const newer = supersededBy ?? (await supersedingRelease());
					// Every planned batch still records a step, so the run stays a
					// complete record; the newer release's own sync writes these rows.
					if (newer)
						return JSON.stringify(
							supersededBatchReport(batch, newer, mode, plan.toolIds),
						);
					const { runToolSchemaSync } =
						await import("../services/tool-schema-sync");
					const options: ToolSchemaSyncInput =
						mode === "projection"
							? {
									...payload,
									appId: plan.appId,
									mode,
									endpoints: batch,
									// The frozen slice of the plan-wide id map. Never let a
									// batch re-resolve its own ids: collisions are only visible
									// across the whole surface, and `upsertTool` matches on
									// (app_id, tool_id), so two batches that independently
									// generated the same bare id would clobber each other's row
									// without tripping the residual-collision guard.
									toolIdOverrides: pickToolIds(plan.toolIds, batch),
									limit,
								}
							: {
									...payload,
									appId: plan.appId,
									mode,
									toolIds: batch,
									limit,
								};
					// Deliberately no `env`: the tools/list_changed broadcast fires once,
					// after every batch succeeds, not once per batch.
					const result = await runToolSchemaSync(db(), options);
					return JSON.stringify(toBatchReport(result));
				},
			);
			const report = JSON.parse(reportJson) as ToolSchemaSyncBatchReport;
			supersededBy ??= supersededReleaseOf(report);
			aggregate = mergeSyncBatchReport(aggregate, report);
		}

		if (supersededBy) return aggregate;

		const fullPlatformProjection =
			mode === "projection" &&
			!payload.appId &&
			!payload.router &&
			!payload.endpoints &&
			!payload.toolIds &&
			payload.limit === undefined &&
			payload.includeInternal !== false;

		// The endpoint batches never see retired endpoints. Delete only the
		// explicitly retired rows before snapshotting or publishing the catalog.
		if (
			fullPlatformProjection &&
			apply &&
			payload.pruneStale !== false &&
			aggregate.failed === 0
		) {
			const deleted = await step.do(
				"prune retired tool projections",
				{ retries: { limit: 3, delay: "5 seconds" }, timeout: "30 seconds" },
				async () => {
					if (await supersedingRelease()) return 0;
					const { pruneRetiredToolProjections } =
						await import("../services/tool-projection-sync");
					return pruneRetiredToolProjections(db(), plan.appId);
				},
			);
			aggregate.deleted += deleted;
			aggregate.planned += deleted;
			aggregate.total += deleted;
		}
		// A newer release replaced this one after its last batch. Its own sync
		// publishes; publishing here would consume that release's receipt.
		if (releaseSha !== undefined && this.env.GIT_SHA !== releaseSha)
			return aggregate;

		const changed = aggregate.created + aggregate.updated + aggregate.deleted;

		// Everything below is reachable only after every batch step returned, AND
		// only when every endpoint in every batch actually projected.
		//
		// A batch that THROWS errors the instance, so it never reaches here. But a
		// batch can also return `failed: N` without throwing — a per-endpoint
		// write failure is reported, not raised. Gating only on `changed > 0`
		// therefore announced and purged a surface that was known to be
		// incomplete: the gateway's aggregate cache would be replaced with a
		// half-projected copy, which is strictly worse than continuing to serve
		// the stale one. `stripUnknownTopLevelKeys` validates against that cached
		// schema, so a half-published projection makes the gateway reject its own
		// successful responses.
		//
		// The run still reports the failures; it just refuses to publish them.
		if (apply && aggregate.failed === 0) {
			await step.do(
				"snapshot organization gateway tool contracts",
				{ retries: { limit: 2, delay: "5 seconds" }, timeout: "5 minutes" },
				async () => {
					const { snapshotOrganizationGatewayToolContracts } =
						await import("../services/gateway-tool-contract-snapshot");
					try {
						return await snapshotOrganizationGatewayToolContracts(
							db(),
							this.env.R2_BUCKET,
						);
					} catch (error) {
						// The engine records only name and message, so a query error's
						// provider cause would be lost. Append its fixed-phrase class.
						const { safeErrorClassification } =
							await import("../lib/safe-log-metadata");
						const { causeChain } = safeErrorClassification(error);
						if (error instanceof Error && causeChain)
							error.message += `\ncause: ${JSON.stringify(causeChain)}`;
						throw error;
					}
				},
			);
		}

		// Full release projections reconcile metadata-only migrations too. Scoped
		// runs must not consume the release receipt for the rest of the surface.
		const reconcileRelease =
			fullPlatformProjection && /^[a-f0-9]{40}$/.test(this.env.GIT_SHA ?? "");
		if (apply && aggregate.failed === 0 && (changed > 0 || reconcileRelease)) {
			const publication = await step.do(
				"purge aggregate tool cache",
				{ retries: { limit: 2, delay: "5 seconds" }, timeout: "30 seconds" },
				async () => {
					const { reconcileToolMetadataPublication } =
						await import("../services/tool-metadata-publication");
					return reconcileToolMetadataPublication(db(), this.env, {
						changed: changed > 0,
						reconcileRelease,
					});
				},
			);
			if (publication.published) {
				await step.do(
					"publish tool list changed",
					{ retries: { limit: 2, delay: "5 seconds" }, timeout: "30 seconds" },
					async () => {
						const { publishMcpListChangedEvents } =
							await import("../lib/mcp-subscriptions");
						await publishMcpListChangedEvents(
							this.env,
							{
								apps: await listMcpInventoryApps(db(), [aggregate.appId]),
							},
							[
								"notifications/tools/list_changed",
								"notifications/resources/list_changed",
							],
						);
						return { published: true };
					},
				);
			}
		}

		return aggregate;
	}
}

const SUPERSEDED_MESSAGE = "Superseded by release ";

/**
 * Skips a batch as a counter-complete report, so Ship's proof of the run
 * still sees one valid report per planned batch.
 */
function supersededBatchReport(
	batch: string[],
	release: string,
	mode: "schema" | "projection",
	toolIds: Record<string, string> | undefined,
): ToolSchemaSyncBatchReport {
	return toBatchReport({
		appId: "",
		mode,
		source: "rpc",
		target: "both",
		apply: true,
		total: batch.length,
		planned: 0,
		created: 0,
		updated: 0,
		deleted: 0,
		inSync: 0,
		skipped: batch.length,
		failed: 0,
		items: batch.map((key) => ({
			toolUuid: null,
			toolId: mode === "projection" ? (toolIds?.[key] ?? key) : key,
			endpoint: mode === "projection" ? key : null,
			status: "skipped" as const,
			changed: [],
			message: `${SUPERSEDED_MESSAGE}${release}`,
		})),
	});
}

function supersededReleaseOf(
	report: ToolSchemaSyncBatchReport,
): string | undefined {
	const message = report.items.find(
		(item) =>
			item.status === "skipped" && item.message?.startsWith(SUPERSEDED_MESSAGE),
	)?.message;
	return message?.slice(SUPERSEDED_MESSAGE.length);
}

function pickToolIds(
	toolIds: Record<string, string> | undefined,
	batch: string[],
): Record<string, string> | undefined {
	if (!toolIds) return undefined;
	const slice: Record<string, string> = {};
	for (const key of batch) {
		const resolved = toolIds[key];
		if (resolved) slice[key] = resolved;
	}
	return slice;
}
