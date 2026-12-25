import { SKILL_TOOL_CALL_KIND } from "@tedix/api-contract/schemas/mcp-governance";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { createApprovalRequestWithAudit } from "@tedix/db/queries/approvals/create";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { consumeOwnerToolApproval } from "@tedix/db/queries/owner-tool-approvals/consumption";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { approvingUserId } from "./kernel/write-executor-owner-tool";
import { assertGatewayOrganization, serviceOs } from "./mcp-governance-context";
import { consumedApprovalEvidence } from "./owner-tool-call-identity";
import { readLiveSkillToolRun } from "./skill-tool-run";

const APPROVAL_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_ARGS_CHARS = 256 * 1024;

/**
 * One request per exact call: the id is derived from the fingerprint, so a
 * retried or resumed call finds its own card and never opens a second one.
 */
function approvalIdFor(fingerprint: string): string {
	const variant = ((Number.parseInt(fingerprint[16]!, 16) & 3) | 8).toString(
		16,
	);
	return [
		fingerprint.slice(0, 8),
		fingerprint.slice(8, 12),
		`8${fingerprint.slice(13, 16)}`,
		`${variant}${fingerprint.slice(17, 20)}`,
		fingerprint.slice(20, 32),
	].join("-");
}

export const requestSkillToolApproval =
	serviceOs.requestSkillToolApproval.handler(async ({ context, input }) => {
		await assertGatewayOrganization(context, input.organizationId);
		const { create, ...call } = input;
		// The stored card must show everything the call would send.
		if (JSON.stringify(call.args).length > MAX_ARGS_CHARS)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This call is too large to show for approval",
			);
		const live = await readLiveSkillToolRun(context, call);
		if (!live)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The skill run cannot request approval for this tool",
			);
		const { run, skill } = live;
		const fingerprint = await canonicalDigest({
			...call,
			kind: SKILL_TOOL_CALL_KIND,
			workflowSourceHash: run.workflowSourceHash,
		});
		const id = approvalIdFor(fingerprint);
		const now = new Date().toISOString();
		const read = () =>
			getApprovalRequestById(context.db, id, call.organizationId);
		let approval = await read();
		if (!approval) {
			if (!create) return { status: "none" as const };
			try {
				approval = await createApprovalRequestWithAudit(
					context.db,
					{
						id,
						orgId: call.organizationId,
						// The run's own tedi, so it can never decide its own request.
						tediId: call.tediId,
						actionType: "mcp.tool_call",
						description: `Let the skill "${skill.title}" run ${call.toolId.replace(/[_-]+/g, " ")} on ${call.appSlug}`,
						payload: {
							kind: SKILL_TOOL_CALL_KIND,
							...call,
							skillName: skill.title,
							skillRevision: run.skillRevision ?? null,
							initiatedByTediId: call.tediId,
							fingerprint,
						},
						createdAt: now,
						expiresAt: new Date(Date.now() + APPROVAL_WINDOW_MS).toISOString(),
					},
					{
						organizationId: call.organizationId,
						actorId: call.tediId,
						actorType: "tedi",
						action: "approval.requested",
						resourceType: "approval_request",
						resourceId: id,
						metadata: {
							source: "mcp.gateway",
							appSlug: call.appSlug,
							toolId: call.toolId,
							skillId: call.skillId,
							skillRevision: run.skillRevision ?? null,
							runId: call.runId,
						},
					},
				);
			} catch (error) {
				// A concurrent attempt of the same call opened the card first.
				approval = await read();
				if (!approval) throw error;
			}
		}
		if (approval.payload.fingerprint !== fingerprint)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Approval is for a different skill call",
			);
		return approvalState(context, approval, fingerprint, now);
	});

async function approvalState(
	context: BaseContext,
	approval: TediApprovalRequest,
	fingerprint: string,
	now: string,
) {
	const organization = await getOrganizationById(context.db, approval.orgId);
	const origin =
		organization &&
		buildSurfaceUrl("os", organization.slug, {
			platformDomain: platformDomain(context.env),
		});
	const result = {
		approvalRequestId: approval.id,
		url: `${(origin ?? "").replace(/\/+$/, "")}/work?tab=needs-you&type=approvals&approval=${approval.id}`,
	};
	if (approval.payload.consumedAt)
		return { ...result, status: "used" as const };
	if (
		approval.expiresAt <= now &&
		["pending", "approved"].includes(approval.status)
	)
		return { ...result, status: "expired" as const };
	if (approval.status === "pending")
		return { ...result, status: "pending" as const };
	if (approval.status !== "approved")
		return {
			...result,
			status:
				approval.status === "expired"
					? ("expired" as const)
					: ("rejected" as const),
		};
	// A decision only counts while the person who made it may still make it.
	const approver = approvingUserId(approval.resolvedBy);
	if (
		!approver ||
		!(await isActiveOwnerOrAdmin(context, approval.orgId, approver)) ||
		!(await consumeOwnerToolApproval(context.db, {
			id: approval.id,
			organizationId: approval.orgId,
			fingerprint,
			now,
		}))
	)
		return { ...result, status: "void" as const };
	return {
		...result,
		status: "approved" as const,
		evidence: await consumedApprovalEvidence(
			approval,
			{
				presentation: "skill_call.v1",
				toolId: approval.payload.toolId,
				argsDigest: await canonicalDigest(approval.payload.args ?? {}),
			},
			now,
		),
	};
}
