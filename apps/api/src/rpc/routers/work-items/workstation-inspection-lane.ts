import { RepositoryInspectionResultSchema } from "@tedix/api-contract/schemas/workstation-repository-inspection";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import {
	findReusableWorkAttemptInspection,
	getWorkAttemptInspection,
	requestWorkAttemptInspection,
} from "@tedix/db/queries/work-items/attempt-inspections";
import type { WorkAttempt } from "@tedix/db/schema/work-attempts";
import { createError, createErrorWithData, ErrorCodes } from "../../orpc";
import type { authOs } from "./work-authorization";
import { rethrowWorkItemWriteError } from "./work-item-errors";

export type InspectionHandlerArgs = Parameters<
	Parameters<typeof authOs.inspectAttemptRepository.handler>[0]
>[0];

/** Repository identity the Work Item binds its lane checkout to, when it has one. */
function boundRepository(workItem: {
	metadata?: unknown;
	provenance?: unknown;
}): string | null {
	const metadata = isRecord(workItem.metadata) ? workItem.metadata : {};
	const laneDispatch = isRecord(metadata.laneDispatch)
		? metadata.laneDispatch
		: {};
	if (
		typeof laneDispatch.repository === "string" &&
		laneDispatch.repository.trim()
	)
		return laneDispatch.repository.trim();
	const provenance = isRecord(workItem.provenance) ? workItem.provenance : {};
	if (
		typeof provenance.githubFullName === "string" &&
		/^[-\w.]+\/[-\w.]+$/.test(provenance.githubFullName)
	)
		return provenance.githubFullName;
	return null;
}

/**
 * The executor/session fence the Attempt row currently holds. A viewer names
 * the Attempt but carries none of these secrets; resolving them server-side
 * lets the authoritative check prove liveness, expiry and successor freshness
 * without demanding a fence the viewer cannot know. `team` and `organization`
 * executors cannot satisfy the Attempt identity CHECK and carry no executor
 * predicate.
 */
export function attemptSessionBinding(attempt: WorkAttempt) {
	return {
		executor:
			attempt.executorType === "human" ||
			attempt.executorType === "tedi" ||
			attempt.executorType === "external_agent"
				? {
						type: attempt.executorType,
						id: attempt.executorId,
					}
				: undefined,
		sessionId: attempt.executorSessionId ?? undefined,
		externalSessionKey: attempt.externalSessionKey ?? undefined,
	};
}

/**
 * How long one request waits for the runner's bounded answer before it
 * reports the claim as pending. It stays well under the 15 s gateway limit
 * so the caller always gets the pending answer instead of a timeout.
 */
const LANE_INSPECTION_WAIT_MS = 8_000;
const LANE_INSPECTION_POLL_MS = 1_000;
/** The runner answers a claim inside this window; the claim then expires. */
const LANE_INSPECTION_CLAIM_MS = 90_000;
/** A retry this soon after the runner's answer reads that answer. */
const LANE_INSPECTION_REUSE_MS = 30_000;
/** When a caller told the claim is pending should ask again. */
const LANE_INSPECTION_RETRY_AFTER_MS = 3_000;

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The external-agent branch of raw repository inspection: the viewer's request
 * becomes a claim the lane runner answers through its fenced step channel.
 * Authority is bound at request time to the authoritative live Attempt and the
 * repository the Work Item pins, and re-verified before the stored observation
 * is returned, so a stale or replaced Attempt can never serve a response.
 */
export async function awaitLaneInspection({
	input,
	context,
	workItem,
	attempt,
}: {
	input: InspectionHandlerArgs["input"];
	context: InspectionHandlerArgs["context"];
	workItem: {
		id: string;
		orgId: string;
		metadata?: unknown;
		provenance?: unknown;
	};
	attempt: WorkAttempt;
}) {
	const at = new Date().toISOString();
	const machineName =
		isRecord(attempt.metadata) &&
		typeof attempt.metadata.machineName === "string"
			? attempt.metadata.machineName
			: undefined;
	const reusable = await findReusableWorkAttemptInspection(context.db, {
		orgId: workItem.orgId,
		workItemId: workItem.id,
		attemptId: attempt.id,
		operation: input.operation,
		path: input.path,
		reportedSince: new Date(
			Date.now() - LANE_INSPECTION_REUSE_MS,
		).toISOString(),
		at,
	});
	const request =
		reusable ??
		(await requestWorkAttemptInspection(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			attemptId: attempt.id,
			clientRequestId: crypto.randomUUID(),
			operation: input.operation,
			path: input.path,
			repository: boundRepository(workItem) ?? undefined,
			machineName,
			expiresAt: new Date(Date.now() + LANE_INSPECTION_CLAIM_MS).toISOString(),
			at,
		}));
	if (!request)
		throw createError(
			ErrorCodes.CONFLICT,
			"Active repository inspection authority is unavailable",
		);
	const deadline = Math.min(
		Date.now() + LANE_INSPECTION_WAIT_MS,
		Date.parse(request.expiresAt),
	);
	for (;;) {
		const row = await getWorkAttemptInspection(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			inspectionId: request.id,
		});
		if (row?.status === "reported" && isRecord(row.resultJson)) {
			const parsed = RepositoryInspectionResultSchema.safeParse(row.resultJson);
			if (!parsed.success)
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					"Invalid repository inspection response",
				);
			// The observation counts only under the Attempt that asked for it.
			await getAuthoritativeWorkItemAttempt(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: attempt.id,
				...attemptSessionBinding(attempt),
			}).catch(rethrowWorkItemWriteError);
			return { result: parsed.data, row, startedAt: at };
		}
		if (!row || row.expiresAt <= new Date().toISOString())
			throw createError(
				ErrorCodes.CONFLICT,
				"The runner did not answer this repository inspection before it expired; request it again",
			);
		if (Date.now() >= deadline)
			throw createErrorWithData(
				ErrorCodes.CONFLICT,
				`The runner has not answered repository inspection ${row.id} yet. Repeat the same request in ${LANE_INSPECTION_RETRY_AFTER_MS / 1000} s to read its answer; the claim stays open until ${row.expiresAt}.`,
				{
					reason: "inspection_pending",
					inspectionId: row.id,
					retryAfterMs: LANE_INSPECTION_RETRY_AFTER_MS,
					expiresAt: row.expiresAt,
				},
			);
		await sleep(LANE_INSPECTION_POLL_MS);
	}
}

export async function inspectLaneRepository(
	args: Parameters<typeof awaitLaneInspection>[0],
) {
	return (await awaitLaneInspection(args)).result;
}
