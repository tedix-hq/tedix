import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { getWorkItemBySourceIntentId } from "@tedix/db/queries/work-items/work-item-reads";
import type { BaseContext } from "../../orpc";
import { errorMessage, nonNullRecord } from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

/** The Work Item could not be read, which is not the same as having none. */
export class DelegationWorkItemReadError extends Error {
	constructor(cause: unknown) {
		super(errorMessage(cause), { cause });
	}
}

/**
 * Resolve the Work Item tracking a direct-delegation run: the id saved on the
 * run, else the Work Item created for its child run. A child linked after its
 * Home turn was canceled has no saved id. Null means there is no Work Item; a
 * failed read throws DelegationWorkItemReadError, so a completion wake retries it.
 */
export async function resolveDelegationWorkItemId(
	context: BaseContext,
	row: KernelRuntimeRun,
): Promise<string | null> {
	const stamped =
		optionalString(nonNullRecord(row.metadata)?.workItemId) ??
		optionalString(nonNullRecord(row.runtimeMetadata)?.workItemId);
	if (stamped) return stamped;
	if (!row.childRunId) return null;
	try {
		const item = await getWorkItemBySourceIntentId(context.db, {
			orgId: row.organizationId,
			sourceIntentId: row.childRunId,
		});
		return item?.id ?? null;
	} catch (error) {
		throw new DelegationWorkItemReadError(error);
	}
}
