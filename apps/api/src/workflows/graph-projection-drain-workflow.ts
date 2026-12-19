/**
 * Durable D1 -> Neo4j projection consumer.
 *
 * D1 triggers own event creation. This Workflow reads an ordered keyset batch,
 * hydrates current canonical rows in one D1 batch, writes nodes before
 * relationships, verifies Neo4j write counts, and only then advances the
 * tenant cursor. Product graph reads remain disabled until a full catch-up,
 * baseline repair, stale-generation cleanup, and governed certification all
 * succeed. GDS refresh is an explicit maintenance operation with its own
 * admission watermark; the ordinary projection drain never mutates it.
 */

import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	acquireGraphProjectionLease,
	releaseGraphProjectionLease,
	renewGraphProjectionLease,
} from "@tedix/db/queries/graph-projection/lease-cursor";
import {
	getGraphProjectionReadState,
	setGraphProjectionReadiness,
} from "@tedix/db/queries/graph-projection/readiness";
import { getGraphDbSecrets } from "../integrations/graph-db/client";
import { withCoreStoreSteps } from "./core-store-step";
import { drainGraphProjectionBatches } from "./graph-projection-drain-batches";
import {
	checkGraphProjectionCatchUp,
	confirmGraphProjectionCursorReady,
} from "./graph-projection-drain-cursor";

export interface GraphProjectionDrainParams {
	organizationId: string;
	maxBatches?: number;
}

const DEFAULT_MAX_BATCHES = 20;
const MAX_BATCHES = 50;

export class GraphProjectionDrainWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	GraphProjectionDrainParams
> {
	async run(
		event: WorkflowEvent<GraphProjectionDrainParams>,
		step: WorkflowStep,
	) {
		step = withCoreStoreSteps(this.env, step);
		const organizationId = event.payload.organizationId;
		const maxBatches = Math.max(
			1,
			Math.min(
				MAX_BATCHES,
				Math.trunc(event.payload.maxBatches ?? DEFAULT_MAX_BATCHES),
			),
		);
		const db = coreDb(this.env);
		const config = getGraphDbSecrets(this.env);
		if (!config) {
			await step.do(
				"disable-unconfigured",
				{ retries: { limit: 3, delay: "2 seconds" }, timeout: "30 seconds" },
				() =>
					setGraphProjectionReadiness(db, {
						organizationId,
						state: "disabled",
						reason: "graph_db_not_configured",
					}),
			);
			return { status: "disabled" as const, processed: 0 };
		}
		const [
			{ createNeo4jGraphClient },
			{ processProjectionBatch },
			{ certifyGraphProjection },
			{ ensureGraphProjectionSchema, sweepGraphProjectionEpoch },
		] = await Promise.all([
			import("../integrations/graph-db/neo4j"),
			import("../integrations/graph-db/projection-batch"),
			import("../services/graph-projection-certification"),
			import("../services/graph-projection-schema"),
		]);
		const leaseToken = await step.do("lease-token", async (): Promise<string> =>
			crypto.randomUUID(),
		);
		const acquired = await step.do(
			"acquire-lease",
			{ retries: { limit: 3, delay: "2 seconds" }, timeout: "30 seconds" },
			() => acquireGraphProjectionLease(db, organizationId, leaseToken),
		);
		if (!acquired) return { status: "busy" as const, processed: 0 };

		const readinessJson = await step.do(
			"initialize-readiness",
			{ retries: { limit: 3, delay: "2 seconds" }, timeout: "30 seconds" },
			async () => {
				const current = await getGraphProjectionReadState(db, organizationId);
				const epoch = current?.projectionEpoch ?? crypto.randomUUID();
				await setGraphProjectionReadiness(db, {
					organizationId,
					state: "catching_up",
					reason: "outbox_drain_in_progress",
					projectionEpoch: epoch,
					persistedWatermark: current?.persistedWatermark ?? 0,
				});
				return JSON.stringify({
					...current,
					projectionEpoch: epoch,
				});
			},
		);
		const readiness = JSON.parse(readinessJson) as Awaited<
			ReturnType<typeof getGraphProjectionReadState>
		>;
		const projectionEpoch = readiness?.projectionEpoch ?? crypto.randomUUID();

		const { writer } = createNeo4jGraphClient(config);
		await step.do(
			"ensure-governed-schema",
			{ retries: { limit: 3, delay: "5 seconds" }, timeout: "2 minutes" },
			() => ensureGraphProjectionSchema(this.env),
		);
		const { processed, cursor, degradedReason } =
			await drainGraphProjectionBatches({
				db,
				step,
				organizationId,
				leaseToken,
				projectionEpoch,
				maxBatches,
				project: (events) => processProjectionBatch(events, writer),
			});

		const cursorContext = {
			db,
			step,
			organizationId,
			leaseToken,
			projectionEpoch,
			cursor,
		};
		const catchUp = await checkGraphProjectionCatchUp(
			cursorContext,
			degradedReason,
		);
		if (catchUp) {
			return { status: "catching_up" as const, processed, cursor, ...catchUp };
		}

		const cleanup = await step.do(
			"remove-stale-generation",
			{ retries: { limit: 5, delay: "5 seconds" }, timeout: "5 minutes" },
			async () => {
				const renewed = await renewGraphProjectionLease(
					db,
					organizationId,
					leaseToken,
				);
				if (!renewed) throw new Error("graph projection lease was lost");
				return sweepGraphProjectionEpoch({
					env: this.env,
					organizationId,
					projectionEpoch,
					beforeBatch: async () => {
						const renewed = await renewGraphProjectionLease(
							db,
							organizationId,
							leaseToken,
						);
						if (!renewed) throw new Error("graph projection lease was lost");
					},
				});
			},
		);

		const certificationJson = await step.do(
			"certify-projection",
			{ retries: { limit: 3, delay: "5 seconds" }, timeout: "5 minutes" },
			async () => {
				const inspection = await certifyGraphProjection({
					db,
					env: this.env,
					organizationId,
					managedCounts: "hourly",
				});
				return JSON.stringify({
					state: inspection.readiness?.state ?? "catching_up",
					reason: inspection.readiness?.reason ?? null,
					parityPasses: inspection.parityPasses,
					schemaComplete: inspection.schema.complete,
				});
			},
		);
		const certification = JSON.parse(certificationJson) as {
			state: "disabled" | "catching_up" | "ready" | "degraded";
			reason: string | null;
			parityPasses: boolean;
			schemaComplete: boolean;
		};
		if (certification.state !== "ready") {
			await step.do(
				"release-after-certification",
				{ retries: { limit: 3, delay: "2 seconds" }, timeout: "30 seconds" },
				() => releaseGraphProjectionLease(db, organizationId, leaseToken),
			);
			return {
				status:
					certification.state === "degraded"
						? ("degraded" as const)
						: ("catching_up" as const),
				processed,
				cursor,
				certification,
				cleanup,
			};
		}

		const readyConfirmation =
			await confirmGraphProjectionCursorReady(cursorContext);
		if (!readyConfirmation.ready) {
			return {
				status: "catching_up" as const,
				processed,
				cursor,
				pending: readyConfirmation.pending,
				cleanup,
			};
		}
		return {
			status: "ready" as const,
			processed,
			cursor,
			certification,
			cleanup,
		};
	}
}
