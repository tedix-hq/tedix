import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { RepositoryInspectionResultSchema } from "@tedix/api-contract/schemas/workstation-repository-inspection";
import { getWorkstationInspectionAuthority } from "@tedix/db/queries/workstation-lease-bundle";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import { reportWorkAttemptInspection } from "@tedix/db/queries/work-items/attempt-inspections";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	AUTHZ,
	userHoldsPermission,
	withAuthorization,
} from "../../orpc-authorization";
import { createError, ErrorCodes } from "../../orpc";
import { resolveAttemptIdentity } from "./attempt-start";
import {
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import { authOs } from "./work-authorization";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import {
	attemptSessionBinding,
	awaitLaneInspection,
	inspectLaneRepository,
	type InspectionHandlerArgs,
} from "./workstation-inspection-lane";

export async function inspectAttemptRepository({
	input,
	context,
}: InspectionHandlerArgs) {
	const workItem = await assertWorkItemAccess(context, input.id);
	await requireOwnerAdminWorkItemAuthor(
		context,
		workItem.orgId,
		"Raw repository inspection",
	);
	if (!userHoldsPermission(context, "secrets:manage"))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Raw repository inspection requires secrets management authority",
		);
	const scope = {
		orgId: workItem.orgId,
		workItemId: workItem.id,
		attemptId: input.attemptId,
	};
	const recorded = await getRecordedWorkItemAttempt(context.db, scope);
	const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
		...scope,
		...(recorded ? attemptSessionBinding(recorded) : {}),
	}).catch(rethrowWorkItemWriteError);
	if (attempt.executorType === "external_agent")
		return inspectLaneRepository({ input, context, workItem, attempt });
	if (attempt.executorType !== "tedi")
		throw createError(
			ErrorCodes.CONFLICT,
			"Attempt has no governed workstation",
		);
	const tedi = await getTediByIdForOrganization(
		context.db,
		attempt.executorId,
		workItem.orgId,
	);
	const authority = await getWorkstationInspectionAuthority(context.db, {
		orgId: workItem.orgId,
		workItemId: workItem.id,
		attemptId: attempt.id,
		tediId: attempt.executorId,
	});
	if (
		!tedi?.slug ||
		!authority?.workstationLease.bodyGenerationId ||
		!context.env.TEDI_SERVICE
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Live file review is unavailable. Refresh changes while the tedi has an active checkout on this Attempt.",
		);
	const response = await context.env.TEDI_SERVICE.fetch(
		new Request("https://tedi/api/admin/workstation/repository/inspect", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
				"X-Tedix-Host": `${tedi.slug}.tedi.tedix.dev`,
				"X-Tedix-Org-Id": workItem.orgId,
				"X-Tedix-Tedi-Id": tedi.id,
				"X-Tedix-Workstation": "true",
			},
			body: JSON.stringify({
				...input,
				leaseId: authority.workstationLease.id,
				workstationId: authority.workstation.id,
				workItemId: workItem.id,
				generationId: authority.workstationLease.bodyGenerationId,
			}),
		}),
	);
	if (!response.ok)
		throw createError(
			response.status === 409 ? ErrorCodes.CONFLICT : ErrorCodes.BAD_GATEWAY,
			"Repository inspection is unavailable",
		);
	const parsed = RepositoryInspectionResultSchema.safeParse(
		await response.json().catch(() => null),
	);
	if (!parsed.success)
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Invalid repository inspection response",
		);
	return parsed.data;
}

export const inspectAttemptRepositoryProcedure = authOs.inspectAttemptRepository
	.use(AUTHZ.osRead)
	.use(AUTHZ.objectiveRead)
	.handler(inspectAttemptRepository);

const inspectionRunnerOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Only the external-agent executor holding the Attempt may answer its inspection claims; the handler checks organization scope and the recorded request fence",
		},
		"mcp:work.write",
	),
);

/**
 * The lane runner's report channel: it answers exactly the claim it was
 * handed, under the executor identity the request recorded. The stored
 * observation is validated before it can be returned to a viewer.
 */
export const reportAttemptRepositoryInspectionProcedure =
	inspectionRunnerOs.reportAttemptRepositoryInspection.handler(
		async ({ input, context }) => {
			const workItem = await assertWorkItemAccess(context, input.id);
			const { executor, external } = await resolveAttemptIdentity(
				context,
				workItem.orgId,
			);
			if (executor.type !== "external_agent" || !executor.sessionId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only the lane runner holding the Attempt reports inspections",
				);
			const stored = {
				...input.result,
				observedAt: new Date().toISOString(),
				nonAtomic: true as const,
			};
			const result = RepositoryInspectionResultSchema.safeParse(stored);
			if (!result.success)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Invalid repository inspection report",
				);
			const row = await reportWorkAttemptInspection(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				inspectionId: input.inspectionId,
				executorId: executor.id,
				executorSessionId: executor.sessionId,
				externalSessionKey: external?.externalSessionKey,
				result: result.data,
			});
			if (!row)
				throw createError(
					ErrorCodes.CONFLICT,
					"The inspection claim is stale, expired or already answered",
				);
			return { accepted: true };
		},
	);

type ProbeHandlerArgs = Parameters<
	Parameters<typeof authOs.probeAttemptChanges.handler>[0]
>[0];

/**
 * Bounded Check probe: proves a live external-agent Attempt delivers Changes
 * claims and how long the runner took, without exposing repository content.
 * The caller must be an independently admitted external agent holding its own
 * live Attempt (the Check's), never the probed Attempt's own session. Only the
 * `status` operation runs, and the answer is reduced to counts and timings:
 * no paths, hashes, diffs or file bytes leave this handler. Raw inspection
 * stays with owner/admin principals holding secrets:manage.
 */
export async function probeAttemptChanges({
	input,
	context,
}: ProbeHandlerArgs) {
	const workItem = await assertWorkItemAccess(context, input.id);
	const { executor, external } = await resolveAttemptIdentity(
		context,
		workItem.orgId,
	);
	if (executor.type !== "external_agent" || !executor.sessionId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Changes probing requires a verified external-agent Check identity",
		);
	await getAuthoritativeWorkItemAttempt(context.db, {
		orgId: workItem.orgId,
		workItemId: input.checkWorkItemId,
		attemptId: input.checkAttemptId,
		executor: { type: "external_agent", id: executor.id },
		sessionId: executor.sessionId,
		externalSessionKey: external?.externalSessionKey ?? undefined,
	}).catch(rethrowWorkItemWriteError);
	const scope = {
		orgId: workItem.orgId,
		workItemId: workItem.id,
		attemptId: input.attemptId,
	};
	const recorded = await getRecordedWorkItemAttempt(context.db, scope);
	const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
		...scope,
		...(recorded ? attemptSessionBinding(recorded) : {}),
	}).catch(rethrowWorkItemWriteError);
	if (attempt.executorType !== "external_agent")
		throw createError(
			ErrorCodes.CONFLICT,
			"Only lane (external-agent) Attempts can be probed",
		);
	if (
		attempt.executorId === executor.id &&
		attempt.executorSessionId === executor.sessionId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A session cannot probe its own Attempt",
		);
	const calledAt = Date.now();
	const { result, row } = await awaitLaneInspection({
		input: {
			operation: "status" as const,
			id: workItem.id,
			attemptId: attempt.id,
		},
		context,
		workItem,
		attempt,
	});
	const requestedAt = Date.parse(row.createdAt);
	const reportedAt = row.reportedAt ? Date.parse(row.reportedAt) : NaN;
	return {
		delivered: true as const,
		attemptId: attempt.id,
		harness:
			isRecord(attempt.metadata) && typeof attempt.metadata.harness === "string"
				? attempt.metadata.harness
				: null,
		entryCount: result.entryCount ?? result.files?.length ?? 0,
		truncated: result.truncated,
		timedOut: result.timedOut,
		exitCode: result.exitCode,
		requestedAt: row.createdAt,
		reportedAt: row.reportedAt ?? result.observedAt,
		turnaroundMs: Number.isFinite(reportedAt - requestedAt)
			? Math.max(0, reportedAt - requestedAt)
			: null,
		reusedPriorAnswer: requestedAt < calledAt - 1_000,
	};
}

export const probeAttemptChangesProcedure = authOs.probeAttemptChanges
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only a verified external-agent Check holding its own live Attempt may probe; the handler verifies that Attempt and the target's organization, and returns no repository content",
			},
			"mcp:work.read",
		),
	)
	.handler(probeAttemptChanges);
