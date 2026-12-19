import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import type { ToolSchemaSyncInput } from "@tedix/api-contract/contracts/tool-schema-sync";
import { withCoreStoreSteps } from "./core-store-step";
import { runToolSchemaSyncBatchSteps } from "./tool-schema-sync-batch-steps";
import { planToolSchemaSyncStep } from "./tool-schema-sync-plan-step";
import {
	publishMigratedToolMetadataStep,
	publishToolSchemaSyncSteps,
	pruneRetiredToolProjectionsStep,
	snapshotToolContractsStep,
} from "./tool-schema-sync-publication-steps";
import { releaseIsSuperseded } from "./tool-schema-sync-release";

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

/**
 * Regenerates tool schemas from source contracts. A frozen plan and bounded,
 * individually replayable batches keep unscoped runs within Worker memory.
 * Snapshotting and publication wait for all batches to succeed.
 */
export class ToolSchemaSyncWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	ToolSchemaSyncWorkflowInput
> {
	async run(
		event: WorkflowEvent<ToolSchemaSyncWorkflowInput>,
		step: WorkflowStep,
	) {
		step = withCoreStoreSteps(this.env, step);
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
			return publishMigratedToolMetadataStep(step, this.env, expected);
		}

		const payload: ToolSchemaSyncInput = {
			...event.payload,
			apply: event.payload.apply ?? true,
		};
		const releaseSha = event.payload.releaseSha;
		if (releaseSha !== undefined && !/^[a-f0-9]{40}$/.test(releaseSha)) {
			throw new Error("Invalid tool schema sync release");
		}
		// A newer release runs its own sync. While the Worker may still be
		// running the previous release, throw so the step retries.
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

		const plan = await planToolSchemaSyncStep(
			step,
			this.env,
			payload,
			releaseSha,
			supersedingRelease,
		);
		const { aggregate, supersededBy } = await runToolSchemaSyncBatchSteps(
			step,
			this.env,
			payload,
			plan,
			supersedingRelease,
		);

		// A batch can report endpoint failures without throwing. Keep the
		// aggregate for callers, but never publish a partially projected catalog.
		if (supersededBy || !aggregate.apply || aggregate.failed !== 0)
			return aggregate;

		const fullPlatformProjection =
			aggregate.mode === "projection" &&
			!payload.appId &&
			!payload.router &&
			!payload.endpoints &&
			!payload.toolIds &&
			payload.limit === undefined &&
			payload.includeInternal !== false;

		// The endpoint batches never see retired endpoints. Delete only the
		// explicitly retired rows before snapshotting or publishing the catalog.
		if (fullPlatformProjection && payload.pruneStale !== false) {
			const deleted = await pruneRetiredToolProjectionsStep(
				step,
				this.env,
				plan.appId,
				supersedingRelease,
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
		await snapshotToolContractsStep(step, this.env);

		// Full release projections reconcile metadata-only migrations too. Scoped
		// runs must not consume the release receipt for the rest of the surface.
		const reconcileRelease =
			fullPlatformProjection && /^[a-f0-9]{40}$/.test(this.env.GIT_SHA ?? "");
		if (changed > 0 || reconcileRelease) {
			await publishToolSchemaSyncSteps(step, this.env, aggregate.appId, {
				changed: changed > 0,
				reconcileRelease,
			});
		}
		return aggregate;
	}
}
