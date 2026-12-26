import {
	OWN_KEY_FALLBACK_OPERATION,
	type OwnKeyFallback,
} from "@tedix/api-contract/schemas/model-fallback";
import type { AuthorizeRuntimeInferenceInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { DbClient } from "@tedix/db/client";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { insertKernelRuntimeEventIfAbsent } from "@tedix/db/queries/kernel-runtime-events/writes";
import { insertTediRuntimeEvent } from "@tedix/db/queries/tedi-runtime-event-writes";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

/**
 * Record on the run, once, that its call moved from the organization's own
 * key to Tedix credits before it was sent. The chat reads it with the reply.
 * A failed write never stops the call: the audit log already has the move.
 */
export async function recordOwnKeyFallback(
	db: DbClient,
	input: {
		plane: "organization_kernel" | "remote_runtime";
		request: Pick<
			AuthorizeRuntimeInferenceInput,
			"organizationId" | "tediId" | "runId" | "source"
		>;
		ownKeyFallback: OwnKeyFallback;
	},
): Promise<void> {
	const { organizationId, tediId, runId, source } = input.request;
	if (!runId) return;
	const event = {
		id: `own-key-fallback:${runId}`,
		organizationId,
		runId,
		kind: "step.retry" as const,
		payload: {
			operation: OWN_KEY_FALLBACK_OPERATION,
			ownKeyFallback: input.ownKeyFallback,
		},
		createdAt: new Date().toISOString(),
	};
	try {
		if (input.plane === "remote_runtime") {
			// Observers, compaction and judges do not write the reply.
			if (!tediId || (source !== "operator" && source !== "automation")) return;
			await insertTediRuntimeEvent(db, {
				...event,
				tediId,
				runtimeBackend: "cloudflare-agents",
			});
			return;
		}
		const run = await getKernelRuntimeRun(db, { id: runId, organizationId });
		if (run?.status !== "running") return;
		await insertKernelRuntimeEventIfAbsent(db, {
			...event,
			conversationId: run.conversationId,
		});
	} catch (error) {
		console.warn("[runtime-inference-admission] own-key move not recorded", {
			runId,
			exception: safeExceptionTopology(error),
		});
	}
}
