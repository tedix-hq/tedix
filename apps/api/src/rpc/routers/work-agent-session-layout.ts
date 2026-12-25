import { implement } from "@orpc/server";
import { workAgentSessionsContract } from "@tedix/api-contract/contracts/work-agent-sessions";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	withAuthorization,
	withoutPrivateBillingFigures,
} from "../orpc-authorization";
import {
	AGENT_SESSION_READ_SCOPE,
	boardOwnerIdentity,
} from "../human-panel-access";

export const sessionsOs = implement(
	workAgentSessionsContract,
).$context<BaseContext>();
export const authenticatedOs = sessionsOs
	.use(withAuth)
	.use(withoutPrivateBillingFigures);

export const writeOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"The board is private to one human: handlers accept only an authenticated user principal and scope every row to its own organization and canonical user id",
		},
		"mcp:work.write",
	),
);
export const readOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"The board is private to one human: handlers accept only an authenticated user principal and scope every row to its own organization and canonical user id",
		},
		AGENT_SESSION_READ_SCOPE,
	),
);
export const layoutReadOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Personal layout rows belong to the authenticated human or to the freshly verified active owner of its own personal tedi; no caller-selected owner is accepted",
		},
		"mcp:work.read",
	),
);
export const layoutWriteOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Personal layout rows belong to the authenticated human or to the freshly verified active owner of its own personal tedi; no caller-selected owner is accepted",
		},
		"mcp:work.write",
	),
);

export async function requireLayoutOwner(
	context: BaseContext,
): Promise<{ organizationId: string; userId: string }> {
	if (context.authType === "user") return requireBoardOwner(context);
	const organizationId = requireOrgId(context);
	const { resolveOsWorkspaceOwnerCandidate } =
		await import("../../services/os-workspace-visibility");
	const subject = await resolveOsWorkspaceOwnerCandidate(context);
	if (!subject)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A personal layout requires its human owner or their own active personal tedi",
		);
	const { getMemberByUserId } = await import("@tedix/db/queries/member-reads");
	const member = await getMemberByUserId(context.db, organizationId, subject);
	if (member?.status !== "active" || !member.userId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The layout owner needs an active membership and canonical user identity",
		);
	return { organizationId, userId: member.userId };
}

export const projectReadOs = authenticatedOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Project contributors are read-only Work rows scoped to the caller's organization",
		},
		"mcp:work.read",
	),
);

/** The caller's organization and canonical user id, or FORBIDDEN. */
export function requireBoardOwner(context: BaseContext) {
	const owner = boardOwnerIdentity(context);
	if (!owner) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The agent session board requires an authenticated human user",
		);
	}
	return {
		organizationId: requireOrgId(context),
		...owner,
	};
}
