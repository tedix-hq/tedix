import {
	WORK_GMAIL_DRAFT_TRANSPORT,
	WorkGmailDraftContentSchema,
	WorkGmailDraftSettingSchema,
} from "@tedix/api-contract/schemas/work-gmail-draft";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { isOAuthClientToken } from "@tedix/auth/jwt";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { createApprovalRequestWithAudit } from "@tedix/db/queries/approvals/create";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { consumeOwnerToolApproval } from "@tedix/db/queries/owner-tool-approvals/consumption";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import { getScopedWorkItem } from "@tedix/db/queries/work-items/factory-state";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { canonicalDigest } from "../../../lib/blueprint-digest";
import {
	createUnsentWorkGmailDraft,
	resolveWorkGmailMailbox,
} from "../../../services/work-gmail-draft";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { deterministicUuidFromKeyedDigest } from "../kernel/runtime-shared";
import { ownerApprovalUrl } from "../owner-approval-types";
import { workApprovalScopeDigest } from "../owner-tool-call-identity";
import { assertTediAccess } from "../work-items-tedi-access";
import { assertWorkItemAccess } from "./access-guards";
import { authOs } from "./work-authorization";

const toolId = "create_draft";
const scopeChanged = () =>
	createError(
		ErrorCodes.FORBIDDEN,
		"The authorized Gmail draft, mailbox, tedi or Work changed.",
	);

export function isWorkGmailDraftApproval(payload: Record<string, unknown>) {
	return (
		isRecord(payload.target) &&
		payload.target.transport === WORK_GMAIL_DRAFT_TRANSPORT
	);
}

export function requireWorkGmailDraftReviewer(
	context: Pick<
		BaseContext,
		| "organizationId"
		| "authType"
		| "tediId"
		| "user"
		| "externalAgentPrincipalId"
		| "ownerHostSessionId"
		| "browserAgentSeat"
	>,
	request: Pick<TediApprovalRequest, "orgId" | "payload">,
) {
	if (
		context.organizationId !== request.orgId ||
		context.authType !== "user" ||
		context.tediId ||
		context.externalAgentPrincipalId ||
		context.ownerHostSessionId ||
		context.browserAgentSeat ||
		!context.user?.sub ||
		isOAuthClientToken(context.user) ||
		context.user.sub !== request.payload.approverUserId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the designated signed-in human may decide this Gmail draft.",
		);
	return context.user.sub;
}

async function gmailDraftScope(
	context: BaseContext,
	work: Awaited<ReturnType<typeof getScopedWorkItem>>,
	tediId: string,
	content: { subject: string; body: string },
) {
	const organization = await getOrganizationById(context.db, work.orgId);
	const setting = WorkGmailDraftSettingSchema.safeParse(
		organization?.metadata?.workGmailDraft,
	);
	if (
		!organization?.descopeTenantId ||
		!setting.success ||
		work.disposition !== "accepted" ||
		work.accountableOwnerType !== "user" ||
		!work.accountableOwnerId ||
		setting.data.workItemId !== work.id ||
		setting.data.tediId !== tediId ||
		setting.data.contentDigest !== (await canonicalDigest(content))
	)
		throw scopeChanged();
	const reviewer = await getMemberByUserId(
		context.db,
		work.orgId,
		work.accountableOwnerId,
	);
	if (
		reviewer?.status !== "active" ||
		reviewer.kind !== "human" ||
		!["owner", "admin"].includes(reviewer.role)
	)
		throw scopeChanged();
	const mailbox = await resolveWorkGmailMailbox(context, {
		orgId: work.orgId,
		tenantId: organization.descopeTenantId,
		providerAppId: setting.data.providerAppId,
		connectionInstanceId: setting.data.connectionInstanceId,
	});
	return {
		organization,
		approverUserId: reviewer.userId,
		target: {
			transport: WORK_GMAIL_DRAFT_TRANSPORT,
			providerId: "google-gmail",
			mcpToolName: toolId,
			bindingDigest: await canonicalDigest({
				setting: setting.data,
				mailbox: mailbox.digest,
				work: await workApprovalScopeDigest(work),
				approverUserId: reviewer.userId,
			}),
		},
		mailbox,
	};
}

function draftFingerprint(input: {
	orgId: string;
	workItemId: string;
	tediId: string;
	attemptId: string;
	target: Record<string, unknown>;
	args: { subject: string; body: string };
}) {
	return canonicalDigest({ ...input, action: toolId });
}

export const requestWorkGmailDraftProcedure = authOs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the configured tedi holding the Work Attempt can request one draft; the owner must approve independently",
			},
			"mcp:work.write",
		),
	)
	.requestGmailDraft.handler(async ({ context, input }) => {
		const tediId = context.tediId;
		if (
			!tediId ||
			(context.authType !== "tedi" &&
				!(
					context.authType === "service-binding" &&
					context.serviceBindingPrincipal === "mcp-edge"
				)) ||
			context.externalAgentPrincipalId ||
			context.ownerHostSessionId ||
			context.gatewayEndUserId ||
			context.browserAgentSeat
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A verified tedi must request this draft.",
			);
		const work = await assertWorkItemAccess(context, input.id);
		await assertTediAccess(context, tediId, work.orgId);
		const attempt = await getRecordedWorkItemAttempt(context.db, {
			orgId: work.orgId,
			workItemId: work.id,
			attemptId: input.attemptId,
		});
		const now = new Date().toISOString();
		if (
			attempt?.executorType !== "tedi" ||
			attempt.executorId !== tediId ||
			attempt.runtimeState !== "running" ||
			!attempt.admissionId ||
			!attempt.expiresAt ||
			attempt.expiresAt <= now
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This draft requires the tedi's live admitted Work Attempt.",
			);
		const { organization, approverUserId, target } = await gmailDraftScope(
			context,
			work,
			tediId,
			input.content,
		);
		if (attempt.expiresAt <= new Date().toISOString())
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The tedi's Work Attempt expired before Gmail could be verified.",
			);
		const origin = buildSurfaceUrl("os", organization.slug, {
			platformDomain: platformDomain(context.env),
		});
		if (!origin)
			throw createError(ErrorCodes.NOT_FOUND, "Organization OS is unavailable");
		const id = await deterministicUuidFromKeyedDigest(
			"work-gmail-draft",
			`${work.orgId}:${work.id}`,
		);
		const fingerprint = await draftFingerprint({
			orgId: work.orgId,
			workItemId: work.id,
			tediId,
			attemptId: attempt.id,
			target,
			args: input.content,
		});
		const read = () => getApprovalRequestById(context.db, id, work.orgId);
		let approval = await read();
		if (!approval) {
			try {
				approval = await createApprovalRequestWithAudit(
					context.db,
					{
						id,
						orgId: work.orgId,
						tediId,
						actionType: "mcp.tool_call",
						description:
							"Save one draft addressed to the configured Gmail test mailbox itself. Nothing is sent.",
						payload: {
							kind: "mcp_tool_call",
							appSlug: "google-gmail",
							toolId,
							initiatedByUserId: approverUserId,
							approverUserId,
							target,
							args: input.content,
							fingerprint,
							workItemId: work.id,
							requestingAttemptId: attempt.id,
						},
						createdAt: now,
						expiresAt: new Date(
							Date.parse(now) + 24 * 60 * 60 * 1000,
						).toISOString(),
					},
					{
						organizationId: work.orgId,
						actorId: tediId,
						actorType: "tedi",
						action: "approval.requested",
						resourceType: "approval_request",
						resourceId: id,
						metadata: { workItemId: work.id, toolId },
					},
				);
			} catch (error) {
				approval = await read();
				if (!approval) throw error;
			}
		}
		if (
			approval.status !== "pending" ||
			approval.expiresAt <= now ||
			approval.payload.fingerprint !== fingerprint
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"This Work already has a different or used Gmail draft approval.",
			);
		return {
			approvalRequestId: id,
			status: "pending",
			url: ownerApprovalUrl(origin, id, false),
			sent: false,
			broadGrantAdded: false,
		};
	});

export async function executeWorkGmailDraftApproval(
	context: BaseContext,
	approval: TediApprovalRequest,
) {
	const approverUserId = requireWorkGmailDraftReviewer(context, approval);
	const { orgId, tediId, payload } = approval;
	const { workItemId, requestingAttemptId, fingerprint, target } = payload;
	const content = WorkGmailDraftContentSchema.safeParse(payload.args);
	if (
		approval.status !== "approved" ||
		approval.resolvedBy !== `user:${approverUserId}` ||
		typeof workItemId !== "string" ||
		typeof requestingAttemptId !== "string" ||
		typeof fingerprint !== "string" ||
		!isRecord(target) ||
		!isWorkGmailDraftApproval(payload) ||
		payload.toolId !== toolId ||
		!content.success
	)
		throw scopeChanged();
	const work = await getScopedWorkItem(context.db, orgId, workItemId);
	await assertTediAccess(context, tediId, orgId);
	const current = await gmailDraftScope(context, work, tediId, content.data);
	if (
		current.approverUserId !== approverUserId ||
		fingerprint !==
			(await draftFingerprint({
				orgId,
				workItemId,
				tediId,
				attemptId: requestingAttemptId,
				target,
				args: content.data,
			})) ||
		fingerprint !==
			(await draftFingerprint({
				orgId,
				workItemId,
				tediId,
				attemptId: requestingAttemptId,
				target: current.target,
				args: content.data,
			}))
	)
		throw scopeChanged();
	if (
		!(await consumeOwnerToolApproval(context.db, {
			id: approval.id,
			organizationId: orgId,
			fingerprint,
			now: new Date().toISOString(),
			work: { id: work.id, version: work.version },
		}))
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"The Gmail draft approval expired, changed, or was already used.",
		);
	return createUnsentWorkGmailDraft(current.mailbox, content.data);
}
