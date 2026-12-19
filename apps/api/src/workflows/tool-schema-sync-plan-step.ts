import type { WorkflowStep } from "cloudflare:workers";
import type { ToolSchemaSyncInput } from "@tedix/api-contract/contracts/tool-schema-sync";
import { coreDb } from "@tedix/db/core-store/scope";

export interface FrozenToolSchemaSyncPlan {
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

const RELEASE_STEP_RETRIES = {
	limit: 6,
	delay: "5 seconds",
	backoff: "exponential",
} as const;

export async function planToolSchemaSyncStep(
	step: WorkflowStep,
	env: CloudflareEnv,
	payload: ToolSchemaSyncInput,
	releaseSha: string | undefined,
	supersedingRelease: () => Promise<string | undefined>,
): Promise<FrozenToolSchemaSyncPlan> {
	// Cache the ordered work list so a mid-instance deploy cannot change which
	// endpoints belong to a batch when the workflow replays.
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
			// Load the contract graph only when the workflow needs it.
			const {
				planIncrementalToolSchemaSyncProjection,
				planToolSchemaSyncProjection,
				planToolSchemaSyncRows,
			} = await import("../services/tool-schema-sync-plan");
			const { resolveTedixAdminAppId } =
				await import("../services/tool-projection-sync");
			if (supersededBy) {
				return JSON.stringify({
					appId: payload.appId ?? (await resolveTedixAdminAppId(coreDb(env))),
					keys: [],
					toolIds: {},
					supersededBy,
				} satisfies FrozenToolSchemaSyncPlan);
			}
			if (payload.mode === "projection") {
				const adminAppId = await resolveTedixAdminAppId(coreDb(env));
				if (payload.apply && payload.incremental !== false) {
					const plan = await planIncrementalToolSchemaSyncProjection(
						coreDb(env),
						payload,
						adminAppId,
					);
					return JSON.stringify({
						appId: plan.appId,
						keys: plan.endpoints,
						toolIds: plan.toolIds,
						unchanged: plan.unchanged,
						unsupported: plan.unsupported,
					} satisfies FrozenToolSchemaSyncPlan);
				}
				const plan = planToolSchemaSyncProjection(payload, adminAppId);
				return JSON.stringify({
					appId: plan.appId,
					keys: plan.endpoints,
					toolIds: plan.toolIds,
				} satisfies FrozenToolSchemaSyncPlan);
			}
			const plan = await planToolSchemaSyncRows(coreDb(env), payload);
			return JSON.stringify({
				appId: plan.appId,
				keys: plan.toolIds,
			} satisfies FrozenToolSchemaSyncPlan);
		},
	);
	return JSON.parse(planJson) as FrozenToolSchemaSyncPlan;
}
