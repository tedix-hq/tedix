import {
	DRAFT_PREVIEW_TOOL,
	type GuestTurnScope,
	type PrivateDraftPreview,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { DbQueryClient } from "@tedix/db/query-client";
import { listApprovalExecutionReceipts } from "@tedix/db/queries/approval-simulations";
import { getCmsSiteBySlug } from "@tedix/db/queries/cms-sites/records";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { z } from "zod";
import type { TediGuestService } from "./tedi";

const previewReceipt = z.object({
	cmsDraftPreviewSite: z.string().min(1),
	result: z.object({
		success: z.literal(true),
		data: z.object({
			url: z
				.string()
				.max(2_000)
				.regex(/^\/(?!\/)[^\s#]*[?&]_preview=/),
			expiresAt: z.int(),
		}),
	}),
});

export function isApprovedPreviewCall(approval: TediApprovalRequest): boolean {
	const { target, requestingTedi } = approval.payload;
	return (
		approval.actionType === "mcp.tool_call" &&
		approval.status === "approved" &&
		isRecord(requestingTedi) &&
		isRecord(target) &&
		target.mcpToolName === DRAFT_PREVIEW_TOOL
	);
}

/** The signed destination goes straight from the restricted receipt to the browser. */
export async function openApprovedPreview(
	db: DbQueryClient,
	approval: TediApprovalRequest,
	{ scope, service }: { scope: GuestTurnScope; service: TediGuestService },
): Promise<string | null | undefined> {
	const { requestingTedi, initiatedByUserId } = approval.payload;
	if (
		!isApprovedPreviewCall(approval) ||
		scope.othersCanOpen ||
		scope.organizationId !== approval.orgId ||
		scope.senderUserId !== initiatedByUserId ||
		!isRecord(requestingTedi) ||
		requestingTedi.tediId !== scope.tediId ||
		requestingTedi.workspaceId !== scope.workspaceId ||
		requestingTedi.conversationId !== scope.conversationId ||
		!service.workspaceCloudBrowser
	)
		return;
	const receipts = await listApprovalExecutionReceipts(db, {
		organizationId: approval.orgId,
		approvalRequestId: approval.id,
	});
	const receipt = receipts.findLast((row) => row.outcome === "succeeded");
	if (!receipt) return null;
	const preview = previewReceipt.safeParse(receipt.observedResult);
	if (!preview.success) return;
	return openDraftPreview(
		db,
		{
			...preview.data.result.data,
			site: preview.data.cmsDraftPreviewSite,
			id: approval.id,
		},
		{ scope, service },
	);
}

/**
 * Opens a checked draft link in the sender's private browser and returns what
 * the Browser panel shows, or nothing when it could not open. `id` names this
 * preview: opening the same one again keeps the page that is already open.
 */
export async function openDraftPreview(
	db: DbQueryClient,
	{ site: slug, url, expiresAt, id }: PrivateDraftPreview & { id: string },
	{ scope, service }: { scope: GuestTurnScope; service: TediGuestService },
): Promise<string | undefined> {
	if (
		scope.othersCanOpen ||
		!service.workspaceCloudBrowser ||
		expiresAt * 1000 <= Date.now()
	)
		return;
	const site = await getCmsSiteBySlug(db, slug);
	if (site?.organizationId !== scope.organizationId || site.status !== "active")
		return;
	const origin = URL.parse(site.canonicalUrl);
	if (!origin) return;
	const destination = URL.parse(url, origin);
	if (
		!destination ||
		destination.protocol !== "https:" ||
		destination.origin !== origin.origin ||
		destination.username ||
		destination.password ||
		!destination.searchParams.get("_preview")
	)
		return;
	// An RPC or browser error can include the signed URL. Never propagate it.
	const result = await service
		.workspaceCloudBrowser(scope, {
			type: "approved_preview",
			approvalId: id,
			url: destination.href,
			expiresAt: expiresAt * 1000,
		})
		.catch(() => undefined);
	return result?.state === "person" && result.privatePreview
		? result.presentationRevision
		: undefined;
}
