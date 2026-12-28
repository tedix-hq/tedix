import { implement } from "@orpc/server";
import { browserSignInsContract } from "@tedix/api-contract/contracts/browser-sign-ins";
import {
	listBrowserSignIns,
	removeBrowserSignIn,
	stopBrowserSignInTedi,
} from "@tedix/db/queries/browser-sign-ins";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireOrgId } from "../org-scope";
import { withAuthorization } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { BROWSER_SIGN_INS_AUDIT } from "../settings-audit";

const authed = implement(browserSignInsContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the signed-in person may review or end the site sign-ins they kept",
			},
			"connections.read",
		),
	)
	.use(osAudit(BROWSER_SIGN_INS_AUDIT, browserSignInsContract));

/** The signed-in person, never an agent or a tedi acting for them. */
async function signInOwner(context: BaseContext) {
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		context.externalAgentPrincipalId ||
		context.ownerHostSessionId ||
		context.browserAgentSeat ||
		context.tediId
	)
		throw createError(ErrorCodes.FORBIDDEN, "Sign in as a person to continue.");
	const owner = {
		organizationId: requireOrgId(context),
		userId: context.user.sub,
	};
	const member = await getMemberAccessByUserId(
		context.db,
		owner.organizationId,
		owner.userId,
	);
	if (member?.status !== "active")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Sign in as a member of this organization.",
		);
	return owner;
}

const notFound = () =>
	createError(ErrorCodes.NOT_FOUND, "This saved sign-in no longer exists.");

export const browserSignInsRouter = authed.router({
	list: authed.list.handler(async ({ context }) =>
		listBrowserSignIns(context.db, {
			...(await signInOwner(context)),
			now: new Date().toISOString(),
		}),
	),
	stopTedi: authed.stopTedi

		.handler(async ({ context, input }) => {
			const owner = await signInOwner(context);
			if (!(await stopBrowserSignInTedi(context.db, { ...owner, ...input })))
				throw notFound();
			return { id: input.id };
		}),
	remove: authed.remove.handler(async ({ context, input }) => {
		const owner = await signInOwner(context);
		if (!(await removeBrowserSignIn(context.db, { ...owner, id: input.id })))
			throw notFound();
		return { id: input.id };
	}),
});
