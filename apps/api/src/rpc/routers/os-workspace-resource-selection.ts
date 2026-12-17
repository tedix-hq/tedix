import type { OsWorkspaceResourceSelection } from "@tedix/api-contract/schemas/os-workspace-resources";
import { personalResourceScopesCover } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { scopesGrantingConsent } from "@tedix/api-contract/utils/provider-capability-profiles";
import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import {
	supportedCalendarAccounts,
	calendarOwnerUser,
	resolveCalendarAdapter,
} from "../../services/calendar-coordinator/credentials";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { fetchNamedConnection } from "./connections/connection-candidates";

export async function personalAccountBinding(
	context: BaseContext,
	scope: "tenant" | "user",
	providerId: string,
	instanceId?: string,
) {
	if (scope === "tenant") {
		if (!instanceId)
			return { personalOwnerUserId: null, connectionInstanceId: null };
		const instance = await getConnectionInstance(
			context.db,
			{ organizationId: requireOrgId(context) },
			instanceId,
			providerId,
		);
		if (!instance?.tokenSub || !instance.tokenIds.length)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The organization account is unavailable",
			);
		return { personalOwnerUserId: null, connectionInstanceId: instance.id };
	}
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		context.tediId ||
		!instanceId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Select your exact connected personal account",
		);
	const instance = await getConnectionInstance(
		context.db,
		{ userId: context.user.sub },
		instanceId,
		providerId,
	);
	if (!instance || !instance.tokenIds.length || !instance.tokenSub)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The exact personal account is unavailable or belongs to another owner",
		);
	return {
		personalOwnerUserId: context.user.sub,
		connectionInstanceId: instance.id,
	};
}

export async function verifiedResourceScopes(
	context: BaseContext,
	selection: {
		providerId: string;
		connectionScope: "tenant" | "user";
		connectionInstanceId?: string;
		resourceType: string;
		providerResourceId: string;
		requiredScopes: string[];
		providerAccess?: { canRead: boolean; canWrite: boolean } | null;
	},
) {
	if (
		selection.providerId === "google-drive" &&
		["file", "folder"].includes(selection.resourceType)
	) {
		if (!/^[A-Za-z0-9_-]{1,255}$/.test(selection.providerResourceId))
			throw createError(ErrorCodes.BAD_REQUEST, "Invalid Drive object ID");
		return {
			requiredScopes: selection.requiredScopes,
			providerAccess: selection.providerAccess ?? {
				canRead: true,
				canWrite: false,
			},
		};
	}
	if (
		selection.resourceType !== "calendar" ||
		selection.connectionScope !== "user"
	)
		return { requiredScopes: selection.requiredScopes, providerAccess: null };
	if (!selection.connectionInstanceId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Calendar attachment requires an exact named account",
		);
	const orgId = requireOrgId(context);
	const accounts = await supportedCalendarAccounts(
		context,
		orgId,
		selection.connectionScope,
	);
	const account = accounts.find(
		(account) =>
			account.providerId === selection.providerId &&
			account.connectionInstanceId === selection.connectionInstanceId,
	);
	if (!account)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The selected account is not a supported calendar provider",
		);
	const resolved = await resolveCalendarAdapter(context, orgId, {
		...selection,
		connectionInstanceId: selection.connectionInstanceId,
		adapter: account.adapter,
	});
	const calendar = (await resolved.adapter.listCalendars()).find(
		(calendar) => calendar.id === selection.providerResourceId,
	);
	if (!calendar?.canRead)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The selected calendar is not readable through this exact account",
		);
	const token = await fetchNamedConnection(
		context,
		{ userId: calendarOwnerUser(context) },
		selection.providerId,
		selection.connectionInstanceId,
	);
	const accountBinding = await getConnectionInstance(
		context.db,
		{ userId: calendarOwnerUser(context) },
		selection.connectionInstanceId,
		selection.providerId,
	);
	if (
		!token?.id ||
		!accountBinding?.tokenIds.includes(token.id) ||
		token.tokenSub !== accountBinding.tokenSub
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Calendar account identity changed during attachment",
		);
	const observed = token?.scopes ?? [];
	const requiredScopes = scopesGrantingConsent(
		account.adapter === "google"
			? "google-calendar-attach"
			: "microsoft-calendar-read",
		observed,
	);
	if (!requiredScopes.length)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Calendar credential has no verified calendar scopes",
		);
	if (!personalResourceScopesCover(observed, selection.requiredScopes))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The selected account did not grant the requested scopes",
		);
	return {
		requiredScopes,
		providerAccess: { canRead: calendar.canRead, canWrite: calendar.canWrite },
	};
}

/** Shared attachment admission for direct resources and Blueprint installation. */
export async function verifyWorkspaceResourceSelection(
	context: BaseContext,
	selection: OsWorkspaceResourceSelection,
) {
	const binding = await personalAccountBinding(
		context,
		selection.connectionScope,
		selection.providerId,
		selection.connectionInstanceId,
	);
	const verified = await verifiedResourceScopes(context, selection);
	return { ...binding, ...verified };
}
