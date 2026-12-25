import type { WorkAttemptSchema } from "@tedix/api-contract/schemas/work-attempts";
import type { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type * as z from "zod";

export type AttemptPage = {
	data: z.infer<typeof WorkAttemptSchema>[];
	nextCursor: { at: string; id: string } | null;
};
export type QueueReadiness = z.infer<typeof WorkItemReadinessSchema>;

/** Share one lazy read per bounded group without prefetching unused pages. */
export function pollProjection<T>(
	ids: string[],
	size: number,
	load: (ids: string[]) => Promise<Map<string, T>>,
) {
	const reads = new Map<string, () => Promise<Map<string, T>>>();
	for (let offset = 0; offset < ids.length; offset += size) {
		const group = ids.slice(offset, offset + size);
		let request: Promise<Map<string, T>> | undefined;
		for (const id of group) reads.set(id, () => (request ??= load(group)));
	}
	return async (id: string) => {
		const row = (await reads.get(id)?.())?.get(id);
		if (!row) throw new Error(`Work projection did not return ${id}`);
		return row;
	};
}

export type PollWorkReads = {
	attempts: (id: string) => Promise<AttemptPage>;
	readiness: (item: DispatchItem) => Promise<QueueReadiness>;
};

export type DispatchItem = Pick<
	WorkItem,
	| "id"
	| "title"
	| "workKind"
	| "description"
	| "startAt"
	| "acceptanceContract"
	| "disposition"
	| "projectId"
	| "version"
	| "metadata"
	| "accountableOwnerType"
	| "accountableOwnerId"
> & {
	orgId?: WorkItem["orgId"];
	activeAttempt?: unknown;
	/** Owner-granted retries; every `dispatchReadyOnly` list row carries it. */
	attemptGrantCount: number;
	handedInAt?: WorkItem["handedInAt"];
	parentWorkItemId?: WorkItem["parentWorkItemId"];
	reviewOfWorkItemId?: WorkItem["reviewOfWorkItemId"];
	provenance?: WorkItem["provenance"];
	riskLevel?: WorkItem["riskLevel"];
	priority?: WorkItem["priority"];
	reviewPolicy?: WorkItem["reviewPolicy"];
	requiredAuthorities?: WorkItem["requiredAuthorities"];
	requiredCapabilities?: WorkItem["requiredCapabilities"];
	dueDate?: WorkItem["dueDate"];
	deadline?: WorkItem["deadline"];
	executorId?: WorkItem["executorId"];
	executorType?: WorkItem["executorType"];
	dispatchState?: WorkItem["dispatchState"];
	sourceSessionKey?: WorkItem["sourceSessionKey"];
};

/**
 * A dispatch-ready page whose rows lack the grant count would pin every
 * Attempt-limit hold, so an owner's granted retry would never start.
 */
export function dispatchReadyRows(data: unknown): data is DispatchItem[] {
	return (
		Array.isArray(data) &&
		data.every(
			(row) =>
				isRecord(row) &&
				Number.isInteger(row.attemptGrantCount) &&
				(row.attemptGrantCount as number) >= 0,
		)
	);
}
