import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { getChatDispatchMappingByIdempotencyKey } from "@tedix/db/queries/chat-dispatch";
import {
	listTediArtifacts,
	type TediArtifactRow,
} from "@tedix/db/queries/kernel-runtime-events/artifact-reads";
import {
	listTediRuntimeEvents,
	type TediRuntimeEventRow,
} from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import type { BaseContext } from "../../orpc";
import { requireOrgId } from "../../org-scope";
import {
	isRemoteD1TransportError,
	shouldFailSoftChildEvidenceRead,
} from "./runtime-shared";

export type ChildRunEvidenceRows = {
	artifactRows: TediArtifactRow[];
	eventRows: TediRuntimeEventRow[];
	observedRunIds: string[];
};

/**
 * Extra attempts (beyond the first) for a TRANSIENT remote-D1 transport error.
 * Evidence rows for a delegated run are correctly keyed by the stored
 * childRunId (verified against production D1 for the
 * `{tediId}:mcp:{homeRunId}_auto_{tediId}` auto-dispatch shape) — when a read
 * comes back empty-with-error it is a transport flake, not missing data, so a
 * bounded in-request retry heals it instead of rendering "No evidence yet"
 * over a fully-populated ledger.
 */
const TRANSIENT_D1_RETRY_ATTEMPTS = 2;

async function withTransientD1Retry<T>(read: () => Promise<T>): Promise<T> {
	let lastError: unknown;
	for (let attempt = 0; attempt <= TRANSIENT_D1_RETRY_ATTEMPTS; attempt += 1) {
		try {
			return await read();
		} catch (error) {
			if (!isRemoteD1TransportError(error)) throw error;
			lastError = error;
		}
	}
	throw lastError;
}

/** Fetch a bounded page of completed messages when mixed activity hid the final answer. */
export function readChildRunCompletedMessageRows(
	context: BaseContext,
	input: { organizationId: string; tediId: string; runIds: string[] },
): Promise<TediRuntimeEventRow[]> {
	return withTransientD1Retry(() =>
		listTediRuntimeEvents(context.db, {
			organizationId: input.organizationId ?? requireOrgId(context),
			tediId: input.tediId,
			runIds: input.runIds,
			kinds: ["message.completed"],
			order: "desc",
			limit: 16,
		}),
	);
}

/** Fetch a run's retries when a full event window may have dropped them. */
export function readChildRunRetryRows(
	context: BaseContext,
	input: { organizationId: string; tediId: string; runIds: string[] },
): Promise<TediRuntimeEventRow[]> {
	return withTransientD1Retry(() =>
		listTediRuntimeEvents(context.db, {
			...input,
			kinds: ["step.retry"],
			order: "desc",
			limit: 16,
		}),
	);
}

async function readMappedWorkstationRunIds(
	context: BaseContext,
	ref: { runId: string; tediId: string },
): Promise<{ runIds: string[]; readAvailable: boolean }> {
	try {
		const mapping = await withTransientD1Retry(() =>
			getChatDispatchMappingByIdempotencyKey(context.db, ref.runId),
		);
		const mappedRunId = mapping?.runId;
		return {
			runIds: mappedRunId && mappedRunId !== ref.runId ? [mappedRunId] : [],
			readAvailable: true,
		};
	} catch (error) {
		// Fail-soft: a transport flake on the OPTIONAL workstation mapping must
		// not sink the whole evidence read — the primary childRunId query still
		// runs. Non-transient errors propagate.
		if (!shouldFailSoftChildEvidenceRead(error)) throw error;
		console.warn("[kernelRuntime] workstation run-id mapping read failed", {
			exception: safeExceptionTopology(error),
			runId: ref.runId,
			tediId: ref.tediId,
		});
		return { runIds: [], readAvailable: false };
	}
}

async function resolveObservedChildRunIds(
	context: BaseContext,
	ref: {
		includeMappedWorkstationRun?: boolean;
		runId: string;
		tediId: string;
	},
): Promise<{ observedRunIds: string[]; mappingReadAvailable: boolean }> {
	const ids = [ref.runId];
	let mappingReadAvailable = true;
	if (ref.includeMappedWorkstationRun) {
		const mapping = await readMappedWorkstationRunIds(context, ref);
		mappingReadAvailable = mapping.readAvailable;
		for (const mappedRunId of mapping.runIds) {
			if (!ids.includes(mappedRunId)) ids.push(mappedRunId);
		}
	}
	return { observedRunIds: ids, mappingReadAvailable };
}

export async function readChildRunEvidenceRows(
	context: BaseContext,
	input: {
		artifactLimit: number;
		eventLimit: number;
		includeMappedWorkstationRun?: boolean;
		// When provided, a separate query fetches workstation.egress.* events
		// recorded under the kernel run ID (which differs from childRunId).
		kernelRunId?: string;
		organizationId?: string;
		runId: string;
		tediId: string;
	},
): Promise<ChildRunEvidenceRows & { eventReadAvailable: boolean }> {
	const { observedRunIds, mappingReadAvailable } =
		await resolveObservedChildRunIds(context, {
			includeMappedWorkstationRun: input.includeMappedWorkstationRun,
			runId: input.runId,
			tediId: input.tediId,
		});
	let eventReadAvailable = true;
	const readEventRows = (async () => {
		try {
			const rows = await withTransientD1Retry(() =>
				listTediRuntimeEvents(context.db, {
					organizationId: input.organizationId ?? requireOrgId(context),
					tediId: input.tediId,
					runIds: observedRunIds,
					order: "desc",
					limit: input.eventLimit,
				}),
			);
			// Late tool events can push a terminal receipt out of the activity page.
			const terminalKinds = [
				"run.completed",
				"run.failed",
				"run.canceled",
			] as const;
			if (
				input.eventLimit > 0 &&
				rows.length >= input.eventLimit &&
				!rows.some((row) => terminalKinds.some((kind) => kind === row.kind))
			) {
				const terminalRows = await withTransientD1Retry(() =>
					listTediRuntimeEvents(context.db, {
						organizationId: input.organizationId ?? requireOrgId(context),
						tediId: input.tediId,
						runIds: observedRunIds,
						kinds: terminalKinds,
						order: "desc",
						limit: 1,
					}),
				);
				return [...rows, ...terminalRows].sort((a, b) =>
					b.createdAt.localeCompare(a.createdAt),
				);
			}
			return rows;
		} catch (error) {
			if (!shouldFailSoftChildEvidenceRead(error)) throw error;
			eventReadAvailable = false;
			console.warn("[kernelRuntime] child runtime event evidence read failed", {
				exception: safeExceptionTopology(error),
				organizationId: input.organizationId ?? requireOrgId(context),
				runIds: observedRunIds,
				tediId: input.tediId,
			});
			return [] as TediRuntimeEventRow[];
		}
	})();
	// Egress events are recorded with runId = kernelRunId (the kernel delegation
	// row PK), not childRunId, so they are invisible to the inArray query above.
	// Fetch them separately and merge so denied egress attempts surface as evidence.
	// Egress kind values recorded by tedi-workstation-runtime (cognitive-runtime schema).
	const WORKSTATION_EGRESS_KINDS = [
		"workstation.egress.allow",
		"workstation.egress.deny",
	] as const;
	const kernelRunId = input.kernelRunId;
	const readEgressRows = kernelRunId
		? (async () => {
				try {
					return await withTransientD1Retry(() =>
						listTediRuntimeEvents(context.db, {
							organizationId: input.organizationId ?? requireOrgId(context),
							tediId: input.tediId,
							runId: kernelRunId,
							kinds: WORKSTATION_EGRESS_KINDS,
							order: "desc",
							limit: input.eventLimit,
						}),
					);
				} catch (error) {
					console.warn(
						"[kernelRuntime] workstation egress event evidence read failed",
						{
							exception: safeExceptionTopology(error),
							kernelRunId,
							organizationId: input.organizationId ?? requireOrgId(context),
							tediId: input.tediId,
						},
					);
					return [] as TediRuntimeEventRow[];
				}
			})()
		: Promise.resolve([] as TediRuntimeEventRow[]);
	const readArtifactRows =
		input.artifactLimit > 0
			? (async () => {
					try {
						return await withTransientD1Retry(() =>
							listTediArtifacts(context.db, {
								organizationId: input.organizationId ?? requireOrgId(context),
								tediId: input.tediId,
								runIds: observedRunIds,
								limit: input.artifactLimit,
							}),
						);
					} catch (error) {
						console.warn(
							"[kernelRuntime] child artifact evidence read failed",
							{
								exception: safeExceptionTopology(error),
								organizationId: input.organizationId ?? requireOrgId(context),
								runIds: observedRunIds,
								tediId: input.tediId,
							},
						);
						return [] as TediArtifactRow[];
					}
				})()
			: Promise.resolve([] as TediArtifactRow[]);
	const [eventRows, egressRows, artifactRows] = await Promise.all([
		readEventRows,
		readEgressRows,
		readArtifactRows,
	]);
	// Merge egress events into the main event list, dedup by id, keep DESC order.
	type EventRow = TediRuntimeEventRow;
	let mergedEventRows: EventRow[] = eventRows;
	if (egressRows.length > 0) {
		const seenIds = new Set(eventRows.map((r: EventRow) => r.id));
		const newEgressRows = egressRows.filter(
			(r: EventRow) => !seenIds.has(r.id),
		);
		if (newEgressRows.length > 0) {
			mergedEventRows = [...eventRows, ...newEgressRows].sort(
				(a: EventRow, b: EventRow) =>
					(b.createdAt ?? "").localeCompare(a.createdAt ?? ""),
			);
		}
	}
	return {
		artifactRows,
		eventRows: mergedEventRows,
		observedRunIds,
		// A primary terminal receipt remains authoritative without its optional mapping.
		eventReadAvailable:
			eventReadAvailable &&
			(mappingReadAvailable ||
				eventRows.some(
					(row) =>
						row.kind === "run.completed" ||
						row.kind === "run.failed" ||
						row.kind === "run.canceled",
				)),
	};
}
