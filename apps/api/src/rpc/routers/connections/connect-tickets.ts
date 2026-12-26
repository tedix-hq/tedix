import { base64UrlEncode } from "@tedix/auth/utils";
import {
	type ConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import {
	fetchNamedTenantConnectionToken,
	fetchPersonalConnectionToken,
} from "@tedix/auth/named-connection-tokens";
import {
	getConnectionConnectTicketByHash,
	redeemConnectionConnectTicket,
	stageConnectionConnectTicket,
} from "@tedix/db/queries/connection-connect-tickets";
import {
	getConnectionInstance,
	recordConnectionGrant,
} from "@tedix/db/queries/connection-instances";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { updateSharedConnections } from "@tedix/db/queries/shared-connection-records";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { getDescopeManagement } from "../../../lib/descope-management";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { AUTHZ, userHoldsPermission } from "../../orpc-authorization";
import {
	type BaseContext,
	createError,
	createErrorWithData,
	ErrorCodes,
} from "../../orpc";
import { requireOrgId } from "../../org-scope";
import { authedOs } from "./policy-resolution";
import { requireUserId } from "./connection-tenant-resolution";

/** Long enough for a provider consent round trip, short enough to bound replay. */
export const CONNECT_TICKET_TTL_MS = 10 * 60 * 1000;

function connectOwner(context: BaseContext, scope: "user" | "tenant") {
	const userId = requireUserId(context);
	const organizationId = requireOrgId(context);
	if (scope === "tenant") {
		if (!userHoldsPermission(context, "integrations:manage"))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Organization accounts require integrations:manage",
			);
		return { organizationId };
	}
	return { userId };
}

export const stageConnectTicket = authedOs.stageConnectTicket
	.use(AUTHZ.appsRead)
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const userId = requireUserId(context);
		const owner = connectOwner(context, input.scope);
		if (input.connectionInstanceId) {
			const instance = await getConnectionInstance(
				context.db,
				owner,
				input.connectionInstanceId,
				input.appId,
			);
			if (!instance)
				throw createError(ErrorCodes.NOT_FOUND, "Account not found");
		}
		const raw = new Uint8Array(32);
		crypto.getRandomValues(raw);
		const ticket = base64UrlEncode(raw);
		const now = Date.now();
		const expiresAt = new Date(now + CONNECT_TICKET_TTL_MS).toISOString();
		await stageConnectionConnectTicket(context.db, {
			id: crypto.randomUUID(),
			organizationId,
			userId,
			providerId: input.appId,
			scope: input.scope,
			connectionInstanceId: input.connectionInstanceId ?? null,
			ticketHash: await sha256Hex(ticket),
			status: "staged",
			expiresAt,
			createdAt: new Date(now).toISOString(),
		});
		return { ticket, expiresAt };
	});

function isUsable(token: ConnectionToken) {
	return (
		!!token.accessToken &&
		!token.reconnectNeeded &&
		(token.expiresAt === undefined || token.expiresAt * 1000 > Date.now())
	);
}

/**
 * List a shared account that has no name once its consent returned. The
 * sign-in provider already stores the grant, so nothing here may fail the
 * connection.
 */
async function recordSharedAccount(
	context: BaseContext,
	organizationId: string,
	appId: string,
) {
	try {
		const client = getDescopeManagement(context.env);
		const organization = await getOrganizationById(context.db, organizationId);
		if (!client || !organization?.descopeTenantId) return;
		const token = await fetchTenantConnectionToken(
			client,
			appId,
			organization.descopeTenantId,
		).catch((error: unknown) => {
			// The consent just returned, so list the account; picking it checks it.
			console.warn("[connections] New shared account was not checked", {
				exception: safeExceptionTopology(error),
			});
			return undefined;
		});
		if (token === null || (token && !isUsable(token))) return;
		await updateSharedConnections(context.db, organizationId, {
			connected: [appId],
		});
	} catch (error) {
		console.error("[connections] Shared account record was not saved", {
			exception: safeExceptionTopology(error),
		});
	}
}

export const redeemConnectTicket = authedOs.redeemConnectTicket
	.use(AUTHZ.appsRead)
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const userId = requireUserId(context);
		const staged = await getConnectionConnectTicketByHash(
			context.db,
			await sha256Hex(input.ticket),
		);
		if (!staged || staged.organizationId !== organizationId)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"This connection was not started in this workspace",
			);
		if (staged.userId !== userId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This connection was started by a different person. Only the person who started it can complete it from their own sign-in.",
			);
		const now = new Date().toISOString();
		if (staged.status !== "staged")
			throw createError(
				ErrorCodes.CONFLICT,
				"This connection was already completed",
			);
		if (staged.expiresAt <= now)
			throw createError(
				ErrorCodes.PRECONDITION_FAILED,
				"This connection took too long; start it again",
			);
		const owner = connectOwner(context, staged.scope);
		const redeemed = await redeemConnectionConnectTicket(context.db, {
			id: staged.id,
			organizationId,
			userId,
			now,
		});
		if (!redeemed)
			throw createError(
				ErrorCodes.CONFLICT,
				"This connection was already completed",
			);
		const result = {
			appId: redeemed.providerId,
			scope: redeemed.scope,
			connectionInstanceId: redeemed.connectionInstanceId,
			recorded: false,
		};
		if (!redeemed.connectionInstanceId) {
			if (redeemed.scope === "tenant")
				await recordSharedAccount(context, organizationId, redeemed.providerId);
			return result;
		}
		const instance = await getConnectionInstance(
			context.db,
			owner,
			redeemed.connectionInstanceId,
			redeemed.providerId,
		);
		if (!instance) throw createError(ErrorCodes.NOT_FOUND, "Account not found");
		const selection = {
			appId: redeemed.providerId,
			externalIdentifier: `tedix_${instance.id}`,
		};
		let token;
		if (redeemed.scope === "user") {
			token = await fetchPersonalConnectionToken(context.env, {
				...selection,
				userId,
			});
		} else {
			const organization = await getOrganizationById(
				context.db,
				organizationId,
			);
			if (!organization?.descopeTenantId)
				throw createError(
					ErrorCodes.PRECONDITION_FAILED,
					"Organization connection target unavailable",
				);
			token = await fetchNamedTenantConnectionToken(context.env, {
				...selection,
				tenantId: organization.descopeTenantId,
			});
		}
		if (!token?.id) return result;
		if (instance.tokenSub && token.tokenSub !== instance.tokenSub)
			throw namedGrantConflict(
				result.scope,
				token.tokenSub ? "subject_mismatch" : "subject_missing",
			);
		if (!isUsable(token)) return result;
		const grants = await recordConnectionGrant(context.db, {
			owner,
			providerId: redeemed.providerId,
			id: instance.id,
			tokenId: token.id,
			tokenSub: token.tokenSub,
		});
		if (!grants.length)
			throw namedGrantConflict(result.scope, "grant_write_rejected");
		return { ...result, recorded: true };
	});

function namedGrantConflict(
	scope: "user" | "tenant",
	phase: "subject_missing" | "subject_mismatch" | "grant_write_rejected",
) {
	console.warn({
		event: "connection.named_grant_verification_conflict",
		scope,
		phase,
	});
	return createErrorWithData(
		ErrorCodes.CONFLICT,
		"Account identity changed during verification",
		{
			reason:
				phase === "subject_mismatch"
					? "account_identity_mismatch"
					: "grant_unverified",
		},
	);
}
