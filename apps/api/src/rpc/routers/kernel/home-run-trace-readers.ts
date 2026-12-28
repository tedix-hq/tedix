import type { HomeRunTrace } from "@tedix/api-contract/schemas/kernel-run-trace";
import {
	listArchivedHomeRunAuditReferences,
	listHomeRunAuditReferences,
} from "@tedix/db/queries/kernel-home-run-trace";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { listKernelRuntimeRuns } from "@tedix/db/queries/kernel-run-reads";
import { mergeLogStoreRows } from "@tedix/db/utils/log-store";
import type { BaseContext } from "../../orpc";
import { homeRunAuditTimeBounds } from "./home-run-trace-latency";
import { nonNullRecord } from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

const SYNTHESIS_SCAN_LIMIT = 300;

export async function readHomeRunTraceRequest(
	context: BaseContext,
	row: KernelRuntimeRun,
): Promise<HomeRunTrace["request"]> {
	if (typeof row.metadata?.kernelRequestId !== "string") return null;
	const { getHomeKernelRequest } =
		await import("@tedix/db/queries/kernel-requests/home");
	const owned = await getHomeKernelRequest(
		context.db,
		row.organizationId,
		row.id,
	);
	if (!owned) return null;

	const { listKernelRequestEvents } =
		await import("@tedix/db/queries/kernel-requests/requests");
	const events = await listKernelRequestEvents(context.db, owned);
	return {
		id: owned.id,
		version: owned.version,
		nextOwner: owned.nextOwner,
		nextAction: owned.nextAction,
		nextDueAt: owned.nextDueAt,
		snapshot: owned.snapshot,
		events: events.map((event) => ({
			id: event.id,
			version: event.version,
			createdAt: event.createdAt,
			snapshot: event.snapshot,
		})),
	};
}

export async function readHomeRunTraceAuditReferences(
	context: BaseContext,
	row: KernelRuntimeRun,
	input: { childRunIds: string[]; assembledAt: string; branchLimit: number },
) {
	const childRuns = await listKernelRuntimeRuns(context.db, {
		organizationId: row.organizationId,
		childRunIds: input.childRunIds,
		orderBy: "none",
		limit: input.branchLimit,
	});
	// The parent also covers missing child records and earlier delegation writes.
	const bounds = homeRunAuditTimeBounds([row, ...childRuns], input.assembledAt);
	if (!bounds) return null;
	const request = {
		organizationId: row.organizationId,
		childRunIds: input.childRunIds,
		...bounds,
		limit: input.branchLimit * 20,
	};
	const [stored, archived] = await Promise.all([
		listHomeRunAuditReferences(context.db, request),
		listArchivedHomeRunAuditReferences(context.db, request),
	]);
	return {
		rows: mergeLogStoreRows([stored, archived.rows], { limit: request.limit }),
		truncated: archived.truncated,
	};
}

export function synthesisChildRunIds(input: { payload: unknown }): string[] {
	const payload = nonNullRecord(input.payload);
	const payloadMetadata = nonNullRecord(payload?.metadata);
	const branchRunIds = Array.isArray(payloadMetadata?.branchRunIds)
		? payloadMetadata.branchRunIds.filter(
				(id): id is string => typeof id === "string",
			)
		: [];
	const directChildRunId =
		typeof payloadMetadata?.childRunId === "string"
			? payloadMetadata.childRunId
			: null;
	// Plan convergence carries its authoritative branch set in the payload.
	// Direct async completion carries one canonical child id.
	if (branchRunIds.length > 0) return [...new Set(branchRunIds)];
	return directChildRunId ? [directChildRunId] : [];
}

export function synthesisEventBelongsToHomeRun(input: {
	eventRunId: string | null;
	homeRunId: string;
	hasHomePlan: boolean;
}): boolean {
	// A plan-convergence event is persisted under its parent Home run. Alarm
	// runtime metadata is only transport context and may batch children from
	// multiple concurrent plans, so it must never override this exact anchor.
	// Direct delegations predate plan-convergence events and still rely on the
	// child-id evidence join below.
	return !input.hasHomePlan || input.eventRunId === input.homeRunId;
}

export async function readHomeRunTraceSynthesis(
	context: BaseContext,
	row: KernelRuntimeRun,
	input: { childRunIds: string[]; hasHomePlan: boolean },
): Promise<HomeRunTrace["synthesis"]> {
	if (input.childRunIds.length === 0) return [];
	const events = await listKernelRuntimeEvents(context.db, {
		organizationId: row.organizationId,
		conversationId: row.conversationId,
		kind: "message.completed",
		order: "desc",
		limit: SYNTHESIS_SCAN_LIMIT,
	});
	const childRunIdSet = new Set(input.childRunIds);
	return events.flatMap((event) => {
		if (
			!synthesisEventBelongsToHomeRun({
				eventRunId: event.runId,
				homeRunId: row.id,
				hasHomePlan: input.hasHomePlan,
			})
		) {
			return [];
		}
		const ids = synthesisChildRunIds(event).filter((id) =>
			childRunIdSet.has(id),
		);
		if (ids.length === 0 || !event.runId) return [];
		const payload = nonNullRecord(event.payload);
		const content = optionalString(payload?.content)?.trim() ?? null;
		return [
			{
				runId: event.runId,
				eventId: event.id,
				childRunIds: ids,
				contentPreview: content ? content.slice(0, 1_000) : null,
				createdAt: event.createdAt,
			},
		];
	});
}
