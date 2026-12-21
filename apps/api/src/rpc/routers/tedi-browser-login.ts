import { implement } from "@orpc/server";
import { tediApprovalsContract } from "@tedix/api-contract/contracts/tedi-approvals";
import {
	BrowserLoginSessionSchema,
	BrowserTakeoverStatusSchema,
} from "@tedix/api-contract/schemas/tedi-browser-policy";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { requireOrgId } from "../org-scope";
import {
	browserLoginSession,
	getBrowserTakeoverStatus,
} from "@tedix/provisioning";
import { getProvisioningConfig } from "./tedis/helpers";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();
const authedOs = approvalsOs.use(withAuth);

export const getBrowserTakeoverStatusProcedure =
	authedOs.getBrowserTakeoverStatus
		.use(AUTHZ.osApprove)
		.handler(async ({ input, context }) => {
			const orgId = requireOrgId(context, "browser takeover");
			const approval = await getApprovalRequestById(context.db, input.id);
			if (!approval || approval.orgId !== orgId)
				throw createError(ErrorCodes.NOT_FOUND, "Browser takeover not found");
			if (approval.actionType !== "browser.live_view_takeover")
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Approval is not a browser takeover",
				);
			const tedi = await getTediByIdForOrganization(
				context.db,
				approval.tediId,
				orgId,
			);
			const config = tedi && getProvisioningConfig(tedi, context.env);
			if (!config)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Tedi runtime is unavailable",
				);
			return BrowserTakeoverStatusSchema.parse(
				await getBrowserTakeoverStatus(config, approval.id),
			);
		});

async function tediBrowserLogin(
	context: BaseContext,
	tediId: string,
	action: "status" | "end",
) {
	const orgId = requireOrgId(context, "browser sign-in");
	const tedi = await getTediByIdForOrganization(context.db, tediId, orgId);
	if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	const config = getProvisioningConfig(tedi, context.env);
	if (!config)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Tedi runtime is unavailable",
		);
	const result = (await browserLoginSession(config, action)) as {
		login?: unknown;
		ended?: unknown;
	};
	const login = BrowserLoginSessionSchema.nullable().parse(
		(action === "end" ? result.ended : result.login) ?? null,
	);
	// A runtime may only report its own tedi's sign-in in this organization.
	return login && login.tediId === tedi.id && login.orgId === orgId
		? { orgId, login }
		: { orgId, login: null };
}

export const getBrowserLoginSessionProcedure = authedOs.getBrowserLoginSession
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => ({
		login: (await tediBrowserLogin(context, input.tediId, "status")).login,
	}));

export const endBrowserLoginSessionProcedure = authedOs.endBrowserLoginSession
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const { orgId, login } = await tediBrowserLogin(
			context,
			input.tediId,
			"end",
		);
		await insertAuditEvent(context.db, {
			organizationId: orgId,
			actorId: context.user?.sub ?? context.authType ?? "unknown",
			actorType: "user",
			action: "tedi.browser_login.end",
			resourceType: "tedi",
			resourceId: input.tediId,
			metadata: toJsonRecord({
				approvalRequestId: login?.approvalRequestId ?? null,
				principal: login?.principal ?? null,
				siteHosts: login?.siteHosts ?? [],
			}),
		});
		return { ended: login };
	});
