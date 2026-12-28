import { ConnectionProviderSchema } from "@tedix/api-contract/schemas/connections";
import { base64UrlEncode } from "@tedix/auth/utils";
import {
	type ConnectionToken,
	fetchConnectionToken,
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
import { updatePersonalConnections } from "@tedix/db/queries/personal-connection-records";
import { clearRefusedAccounts } from "@tedix/db/queries/refused-accounts";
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
import {
	leftOutPermissions,
	saveLeftOutPermissions,
} from "./left-out-permissions";
import { readConnectionProviders } from "./provider-read";
import { saveNamedChecks } from "./personal-account-problems";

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
 * List an account that has no name once its consent returned. The
 * sign-in provider already stores the grant, so nothing here may fail the
 * connection.
 */
async function recordUnnamedAccount(
	context: BaseContext,
	owner: { organizationId: string } | { userId: string },
	appId: string,
): Promise<ConnectionToken | undefined> {
	try {
		const client = getDescopeManagement(context.env);
		if (!client) return;
		let read: Promise<ConnectionToken | null>;
		if ("userId" in owner)
			read = fetchConnectionToken(client, appId, owner.userId);
		else {
			const organization = await getOrganizationById(
				context.db,
				owner.organizationId,
			);
			if (!organization?.descopeTenantId) return;
			read = fetchTenantConnectionToken(
				client,
				appId,
				organization.descopeTenantId,
			);
		}
		const token = await read.catch((error: unknown) => {
			// The consent just returned, so list the account; picking it checks it.
			console.warn("[connections] New account was not checked", {
				exception: safeExceptionTopology(error),
			});
			return undefined;
		});
		if (token === null || (token && !isUsable(token))) return;
		const change = { connected: [appId] };
		if ("userId" in owner)
			await updatePersonalConnections(context.db, owner.userId, change);
		else
			await updateSharedConnections(context.db, owner.organizationId, change);
		return token;
	} catch (error) {
		console.error("[connections] Account record was not saved", {
			exception: safeExceptionTopology(error),
		});
	}
}

/**
 * What the person left out at the provider, also saved for lists that do not
 * check accounts. The connection is complete, so nothing here may fail it.
 */
async function readLeftOut(
	context: BaseContext,
	owner: { organizationId: string } | { userId: string },
	appId: string,
	account: string,
	token: ConnectionToken | undefined,
) {
	if (!token) return [];
	try {
		const { data } = await readConnectionProviders(context, {
			forDisplay: true,
		});
		const provider = data.find((item) => item.appId === appId);
		if (!provider) return [];
		const leftOut = leftOutPermissions(
			ConnectionProviderSchema.parse(provider),
			"userId" in owner ? "user" : "tenant",
			token.scopes ?? [],
		);
		await saveLeftOutPermissions(
			context,
			owner,
			new Map([[account, leftOut.length > 0]]),
		);
		return leftOut;
	} catch (error) {
		console.warn("[connections] New account's permissions were not checked", {
			exception: safeExceptionTopology(error),
		});
		return [];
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
			const { providerId } = redeemed;
			const token = await recordUnnamedAccount(context, owner, providerId);
			return {
				...result,
				leftOut: await readLeftOut(
					context,
					owner,
					providerId,
					providerId,
					token,
				),
			};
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
		await clearRefusedAccounts(context.db, owner, [instance.id]);
		if (redeemed.scope === "user")
			await saveNamedChecks(
				context,
				{ userId },
				new Map([[instance.id, "present"]]),
			);
		return {
			...result,
			recorded: true,
			leftOut: await readLeftOut(
				context,
				owner,
				redeemed.providerId,
				instance.id,
				token,
			),
		};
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
