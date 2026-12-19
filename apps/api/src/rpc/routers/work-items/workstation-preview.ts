import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import {
	RevokeAttemptWorkstationPreviewResultSchema,
	WorkstationPreviewOpenResultSchema,
} from "@tedix/api-contract/schemas/workstation-preview";
import { getWorkstationInspectionAuthority } from "@tedix/db/queries/workstation-lease-bundle";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { submitWorkItemEvidence } from "@tedix/db/queries/work-items/evidence";
import type { WorkAttempt } from "@tedix/db/schema/work-attempts";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { AUTHZ, userHoldsPermission } from "../../orpc-authorization";
import { createError, ErrorCodes } from "../../orpc";
import {
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import { authOs } from "./work-authorization";
import { rethrowWorkItemWriteError } from "./work-item-errors";

type OpenPreviewArgs = Parameters<
	Parameters<typeof authOs.openAttemptWorkstationPreview.handler>[0]
>[0];
type RevokePreviewArgs = Parameters<
	Parameters<typeof authOs.revokeAttemptWorkstationPreview.handler>[0]
>[0];

function tediPreviewRequest(
	tedi: { id: string; slug: string },
	orgId: string,
	path: string,
	body: Record<string, unknown>,
) {
	return new Request(`https://tedi/api/admin/workstation/preview/${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Service-Binding": "true",
			"X-Tedix-Host": `${tedi.slug}.tedi.tedix.dev`,
			"X-Tedix-Org-Id": orgId,
			"X-Tedix-Tedi-Id": tedi.id,
			"X-Tedix-Workstation": "true",
		},
		body: JSON.stringify(body),
	});
}

async function previewErrorMessage(response: Response): Promise<string> {
	const body = (await response.json().catch(() => null)) as unknown;
	if (isRecord(body) && typeof body.error === "string" && body.error)
		return body.error;
	return "Workstation preview is unavailable";
}

/**
 * Resolve the live workstation authority for this Attempt and refuse the same
 * way repository inspection does: only a tedi executor holding the
 * Attempt-bound lease can serve a preview, and only while the lease row is
 * active and unexpired.
 */
async function workstationPreviewAuthority({
	context,
	workItem,
	attemptId,
}: {
	context: OpenPreviewArgs["context"];
	workItem: { id: string; orgId: string };
	attemptId: string;
}) {
	const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
		orgId: workItem.orgId,
		workItemId: workItem.id,
		attemptId,
	}).catch(rethrowWorkItemWriteError);
	if (attempt.executorType !== "tedi")
		throw createError(
			ErrorCodes.CONFLICT,
			"Attempt has no governed workstation preview",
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
			"Live workstation preview is unavailable while the tedi has no active lease on this Attempt.",
		);
	return { attempt, authority, tedi };
}

async function attachPreviewAnnotation({
	context,
	workItem,
	attempt,
	preview,
	fetched,
	label,
}: {
	context: OpenPreviewArgs["context"];
	workItem: { id: string; orgId: string };
	attempt: WorkAttempt;
	preview: { id: string; port: number; sessionId: string };
	fetched: { status: number; contentType: string | null; fetchedAt: string };
	label: string;
}) {
	const evidence = await submitWorkItemEvidence(context.db, {
		orgId: workItem.orgId,
		workItemId: workItem.id,
		attemptId: attempt.id,
		externalSessionKey: attempt.externalSessionKey ?? undefined,
		claimKey: "workstation_preview",
		kind: "annotation",
		uri: `workstation-preview://${attempt.id}/${preview.id}`,
		mediaType: fetched.contentType ?? "text/plain",
		label,
		submittedBy: {
			type: "tedi",
			id: attempt.executorId,
			sessionId: attempt.executorSessionId ?? undefined,
		},
		metadata: {
			previewId: preview.id,
			port: preview.port,
			sessionId: preview.sessionId,
			status: fetched.status,
			fetchedAt: fetched.fetchedAt,
		},
	}).catch(rethrowWorkItemWriteError);
	return {
		id: evidence.id,
		claimKey: evidence.claimKey,
		kind: evidence.kind,
		uri: evidence.uri,
		label: evidence.label ?? null,
	};
}

export const openAttemptWorkstationPreviewProcedure =
	authOs.openAttemptWorkstationPreview
		.use(AUTHZ.osRead)
		.use(AUTHZ.objectiveRead)
		.handler(async ({ input, context }: OpenPreviewArgs) => {
			const workItem = await assertWorkItemAccess(context, input.id);
			await requireOwnerAdminWorkItemAuthor(
				context,
				workItem.orgId,
				"Workstation preview",
			);
			if (!userHoldsPermission(context, "secrets:manage"))
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Workstation preview requires secrets management authority",
				);
			const { attempt, authority, tedi } = await workstationPreviewAuthority({
				context,
				workItem,
				attemptId: input.attemptId,
			});
			const response = await context.env.TEDI_SERVICE.fetch(
				tediPreviewRequest(tedi, workItem.orgId, "open", {
					...input,
					leaseId: authority.workstationLease.id,
					workstationId: authority.workstation.id,
					workItemId: workItem.id,
					generationId: authority.workstationLease.bodyGenerationId,
				}),
			);
			if (!response.ok)
				throw createError(
					response.status === 403
						? ErrorCodes.FORBIDDEN
						: response.status === 404
							? ErrorCodes.NOT_FOUND
							: ErrorCodes.BAD_GATEWAY,
					await previewErrorMessage(response),
				);
			const parsed = WorkstationPreviewOpenResultSchema.safeParse(
				await response.json().catch(() => null),
			);
			if (!parsed.success)
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					"Invalid workstation preview response",
				);
			const evidence = input.annotation
				? await attachPreviewAnnotation({
						context,
						workItem,
						attempt,
						preview: parsed.data.preview,
						fetched: {
							status: parsed.data.status,
							contentType: parsed.data.contentType,
							fetchedAt: parsed.data.fetchedAt,
						},
						label: input.annotation,
					})
				: null;
			return { ...parsed.data, evidence };
		});

export const revokeAttemptWorkstationPreviewProcedure =
	authOs.revokeAttemptWorkstationPreview
		.use(AUTHZ.osRead)
		.use(AUTHZ.objectiveRead)
		.handler(async ({ input, context }: RevokePreviewArgs) => {
			const workItem = await assertWorkItemAccess(context, input.id);
			await requireOwnerAdminWorkItemAuthor(
				context,
				workItem.orgId,
				"Workstation preview",
			);
			if (!userHoldsPermission(context, "secrets:manage"))
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Workstation preview requires secrets management authority",
				);
			const { authority, tedi } = await workstationPreviewAuthority({
				context,
				workItem,
				attemptId: input.attemptId,
			});
			const response = await context.env.TEDI_SERVICE.fetch(
				tediPreviewRequest(tedi, workItem.orgId, "revoke", {
					...input,
					leaseId: authority.workstationLease.id,
					workstationId: authority.workstation.id,
					workItemId: workItem.id,
					generationId: authority.workstationLease.bodyGenerationId,
				}),
			);
			if (!response.ok)
				throw createError(
					response.status === 403
						? ErrorCodes.FORBIDDEN
						: response.status === 404
							? ErrorCodes.NOT_FOUND
							: ErrorCodes.BAD_GATEWAY,
					await previewErrorMessage(response),
				);
			const parsed = RevokeAttemptWorkstationPreviewResultSchema.safeParse(
				await response.json().catch(() => null),
			);
			if (!parsed.success)
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					"Invalid workstation preview revocation response",
				);
			return parsed.data;
		});
