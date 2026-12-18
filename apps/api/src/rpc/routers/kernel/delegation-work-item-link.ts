import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { listWorkItems } from "@tedix/db/queries/work-items/work-item-reads";
import type { BaseContext } from "../../orpc";
import {
	errorMessage,
	nonNullRecord,
	stringFromPayload,
} from "./runtime-shared";

/**
 * Resolve the Work Item id tracking a direct-delegation run row: the linkage
 * stamped on the run metadata (fast path), else a fallback lookup by
 * sourceIntentId=childRunId. Fail-soft: any error → null.
 */
export async function resolveDelegationWorkItemId(
	context: BaseContext,
	row: KernelRuntimeRun,
): Promise<string | null> {
	const stamped =
		stringFromPayload(nonNullRecord(row.metadata)?.workItemId) ??
		stringFromPayload(nonNullRecord(row.runtimeMetadata)?.workItemId);
	if (stamped) return stamped;
	if (!row.childRunId) return null;
	try {
		const match = (
			await listWorkItems(context.db, {
				orgId: row.organizationId,
				limit: 500,
			})
		).find((item) => item.sourceIntentId === row.childRunId);
		return match?.id ?? null;
	} catch (error) {
		console.warn("[kernelRuntime] resolveDelegationWorkItemId failed", {
			runId: row.id,
			childRunId: row.childRunId,
			error: errorMessage(error),
		});
		return null;
	}
}
