import { implement } from "@orpc/server";
import { poppyAgentContract } from "@tedix/api-contract/contracts/poppy-agent";
import { disconnectPersonalAgent } from "@tedix/db/queries/personal-agent-sessions";
import {
	getPoppyAgentIdentityView,
	setPoppyAgentIdentityEnabled,
} from "../../services/poppy-agent-identity";
import { listConnectedPersonalAgents } from "../../services/poppy-connections";
import { openPoppyRequest } from "../../services/poppy-device-sign-in";
import {
	decidePoppyConsent,
	previewPoppyConsent,
} from "../../services/poppy-direct-sign-in";
import { loadPoppyIssuer } from "../../services/poppy-issuer";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { getRequestOrganizationMembership } from "../org-membership";
import { withOrg } from "../org-scope";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { type TediAccessPolicy, requireTediAccess } from "../tedi-access";

const poppyAgentOs = implement(poppyAgentContract).$context<BaseContext>();

/**
 * Org members reach only tedis their organization owns; platform principals
 * keep cross-organization authority. The permission guards decide who may
 * toggle — a tedi credential never holds `tedis:update`/`tedis:read` scopes.
 */
const POPPY_AGENT_TEDI_ACCESS: TediAccessPolicy = {
	scope: "organization",
	missingOrganizationCode: "FORBIDDEN",
	platformAuthority: "platform-principal",
};

const get = poppyAgentOs.get
	.use(withAuth)
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(
			context,
			input.tediId,
			POPPY_AGENT_TEDI_ACCESS,
		);
		return getPoppyAgentIdentityView(context.env, context.db, tedi);
	});

const setEnabled = poppyAgentOs.setEnabled
	.use(withAuth)
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(
			context,
			input.tediId,
			POPPY_AGENT_TEDI_ACCESS,
		);
		const actor = auditActor(context);
		const view = await setPoppyAgentIdentityEnabled(context.env, context.db, {
			tedi,
			enabled: input.enabled,
			actorId: actor.actorId,
		});
		await emitAuditEvent(context.db, {
			organizationId: context.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: input.enabled
				? "poppy_agent.identity_enabled"
				: "poppy_agent.identity_disabled",
			resourceType: "tedi",
			resourceId: tedi.id,
			metadata: { slug: tedi.slug, clientId: view.clientId },
			ipAddress: context.headers.get("CF-Connecting-IP"),
			userAgent: context.headers.get("User-Agent"),
		});
		return view;
	});

/** The signed-in person, never an agent or service acting for them. */
function requirePerson(context: BaseContext) {
	const { userId, user } = context;
	if (
		context.authType !== "user" ||
		!user?.sub ||
		!userId ||
		context.externalAgentPrincipalId ||
		context.ownerHostSessionId ||
		context.browserAgentSeat ||
		context.tediId
	)
		throw createError(ErrorCodes.FORBIDDEN, "Sign in as a person to continue.");
	return { userId, sub: user.sub };
}

async function loadHumanConsent(
	context: BaseContext,
	input: { organizationId: string } & (
		| { token: string }
		| { userCode: string }
	),
) {
	const { organizationId } = input;
	const { userId: subject, sub } = requirePerson(context);
	if (context.headers.get("Origin") !== new URL(context.env.OS_URL).origin)
		throw createError(ErrorCodes.FORBIDDEN, "Sign in as a person to continue.");
	const member = await getRequestOrganizationMembership(
		context,
		organizationId,
		sub,
		{ canonicalUserId: subject, fallbackToSubject: false },
	);
	if (member?.status !== "active" || member.kind !== "human") {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Sign in as a member of this organization.",
		);
	}
	const issuer = await loadPoppyIssuer(context.env, organizationId);
	const request =
		issuer && (await openPoppyRequest(context.env, issuer, input));
	if (!issuer || !request)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"This sign-in request has expired or changed.",
		);
	return { issuer, request, subject };
}

const previewConsent = poppyAgentOs.previewConsent
	.use(withAuth)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only an active human member of the issuer organization can review these permissions.",
			},
			"apps:read",
		),
	)
	.handler(async ({ input, context }) => {
		const { issuer, request, subject } = await loadHumanConsent(context, input);
		if (request.sub)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Open the original sign-in request.",
			);
		return previewPoppyConsent(context.env, issuer, request, subject);
	});

const decideConsent = poppyAgentOs.decideConsent
	.use(withAuth)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the human member who reviewed the issuer permissions can approve or decline.",
			},
			"apps:read",
		),
	)
	.handler(async ({ input, context }) => {
		const { issuer, request, subject } = await loadHumanConsent(context, input);
		if (!request.sub)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Review the permissions before you approve or decline.",
			);
		if (request.sub !== subject)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This sign-in request belongs to another account.",
			);
		if (input.approvedScopes.some((scope) => !request.scopes.includes(scope)))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Approve only permissions this agent asked for.",
			);
		const result = await decidePoppyConsent(
			context.env,
			issuer,
			request,
			subject,
			input.approvedScopes,
		);
		if (!result)
			throw createError(
				ErrorCodes.CONFLICT,
				"This sign-in request was already answered.",
			);
		return result;
	});

const listConnected = poppyAgentOs.listConnected
	.use(withAuth)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Lists only the personal agents the signed-in person approved.",
			},
			"apps:read",
		),
	)
	.handler(async ({ context }) => {
		const { userId } = requirePerson(context);
		return { items: await listConnectedPersonalAgents(context.db, userId) };
	});

// Membership is not required: a person who left an organization can still end
// the access they gave there.
const disconnect = poppyAgentOs.disconnect
	.use(withAuth)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Ends only access that the signed-in person approved.",
			},
			"apps:write",
		),
	)
	.handler(async ({ input, context }) => {
		const { userId } = requirePerson(context);
		const disconnected = await disconnectPersonalAgent(context.db, {
			...input,
			userId,
			now: Date.now(),
		});
		if (disconnected) {
			const actor = auditActor(context);
			await emitAuditEvent(context.db, {
				organizationId: input.organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "poppy_agent.access_disconnected",
				resourceType: "personal_agent",
				resourceId: input.clientId,
				ipAddress: context.headers.get("CF-Connecting-IP"),
				userAgent: context.headers.get("User-Agent"),
			});
		}
		return { disconnected };
	});

export const poppyAgentContractRouter = poppyAgentOs.router({
	get,
	setEnabled,
	listConnected,
	disconnect,
	previewConsent,
	decideConsent,
});
