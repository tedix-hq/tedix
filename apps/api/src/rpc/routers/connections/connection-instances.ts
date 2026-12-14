import { filterAppConnectionResourceTools } from "@tedix/db/queries/app-connection-resource-access";
import { getToolsByAppId } from "@tedix/db/queries/tools";
import { AUTHZ, userHoldsPermission } from "../../orpc-authorization";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { getConnectionProviderByDescopeAppId } from "@tedix/db/queries/connection-providers";
import {
	getOrganizationById,
	updateOrganizationMetadata,
} from "@tedix/db/queries/organizations";
import { resolveConnectionAccessCheck } from "../../../services/connection-access-check";
import { requireOrgId } from "../../org-scope";
import {
	getAppByIdForOrganization,
	getAppMetadataJson,
	updateAppMetadata,
} from "@tedix/db/queries/app-records";
import { connectionAccountMode } from "@tedix/api-contract/utils/connection-account-mode";
import {
	createConnectionInstance as createConnectionInstanceRecord,
	getConnectionInstance,
	getOrganizationConnectionAllowedResources,
	listConnectionInstances,
	recordConnectionGrant,
	renameConnectionInstance as renameConnectionInstanceRecord,
} from "@tedix/db/queries/connection-instances";
import {
	adoptDefaultPersonalConnection,
	authedOs,
	requireUserId,
	resolveConnectionConsentScopes,
} from "./policy-resolution";
import { collectReferencedProviders } from "./provider-registration";
import { namedConnectionConsentScopes } from "./url-and-scopes";
import { readConnectionProviders } from "./connection-providers-read";

export function connectionOwner(
	context: BaseContext,
	scope: "user" | "tenant",
) {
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

export const bindConnectionInstance = authedOs.bindConnectionInstance
	.use(AUTHZ.appsWrite)
	.handler(async ({ context, input }) => {
		const orgId = requireOrgId(context);
		const instance = await getConnectionInstance(
			context.db,
			connectionOwner(context, input.scope),
			input.connectionInstanceId,
			input.providerId,
		);
		if (!instance) throw createError(ErrorCodes.NOT_FOUND, "Account not found");
		const app = await getAppByIdForOrganization(context.db, input.appId, orgId);
		if (!app)
			throw createError(ErrorCodes.NOT_FOUND, "Installed app not found");
		const metadata = getAppMetadataJson(app);
		const mcpConfig = metadata?.mcpConfig;
		if (mcpConfig?.connectionProviderId !== input.providerId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Choose an app configured for this provider",
			);
		if (
			instance.allowedResources != null ||
			(input.scope === "tenant" &&
				(await getOrganizationConnectionAllowedResources(
					context.db,
					orgId,
					input.providerId,
				)) !== null)
		) {
			const tools = (await getToolsByAppId(context.db, app.id)).filter(
				(tool) => tool.enabled,
			);
			const allowed = await filterAppConnectionResourceTools(
				context.db,
				{
					...app,
					metadata: {
						...app.metadata,
						mcpConfig: {
							...mcpConfig,
							connectionInstanceId: instance.id,
							connectionScope: input.scope,
						},
					},
				},
				tools,
			);
			if (!allowed.length)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Connection resource limits do not allow this app's operations",
				);
		}
		if (!context.env.MCP_SERVICE)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Gateway activation is unavailable; account binding was not changed",
			);
		await updateAppMetadata(context.db, app.id, {
			mcpConfig: {
				...mcpConfig,
				connectionInstanceId: instance.id,
				connectionScope: input.scope,
			},
		});
		if (context.env.MCP_SERVICE) {
			const keys = [
				`mcp-subdomain:${app.slug}`,
				...[app.primaryDomain, app.customMcpDomain]
					.filter(Boolean)
					.map((domain) => `custom:${domain}`),
			];
			const response = await context.env.MCP_SERVICE.fetch(
				new Request("https://internal/__internal/purge-discovery-cache", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Service-Binding": "true",
					},
					body: JSON.stringify({ appId: app.id, appResolutionKeys: keys }),
				}),
			);
			if (
				!response.ok ||
				((await response.json()) as { ok?: boolean }).ok !== true
			)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Account binding saved; gateway refresh failed. Retry before using the app.",
				);
			const aggregateResponse = await context.env.MCP_SERVICE.fetch(
				new Request("https://internal/__internal/purge-aggregate-cache", {
					method: "POST",
					headers: { "X-Service-Binding": "true" },
				}),
			);
			if (
				!aggregateResponse.ok ||
				((await aggregateResponse.json()) as { ok?: boolean }).ok !== true
			)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Account binding saved; gateway refresh failed. Retry before using the app.",
				);
		}
		return { success: true as const };
	});

export const createConnectionInstance = authedOs.createConnectionInstance
	.use(AUTHZ.appsRead)
	.handler(async ({ context, input }) => {
		const orgId = requireOrgId(context);
		const userId = requireUserId(context);
		const owner = connectionOwner(context, input.scope);
		const references = await collectReferencedProviders(context.db, orgId);
		if (!references.ids.has(input.appId))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Provider is not installed in this workspace",
			);
		const provider = (await readConnectionProviders(context)).data.find(
			(p) => p.appId === input.appId,
		);
		if (
			!provider ||
			connectionAccountMode(provider).mode !== "multiple" ||
			!provider.supportedScopes.includes(input.scope)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Provider does not support named OAuth accounts",
			);
		if (input.allowedResources !== undefined && input.scope !== "tenant")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Resource limits require an organization connection",
			);
		const existing = await listConnectionInstances(context.db, owner);
		if (existing.length >= 100)
			throw createError(ErrorCodes.BAD_REQUEST, "Account limit reached");
		if (input.adoptDefault) {
			if (input.scope !== "user")
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Only a personal default account can be adopted",
				);
			const grant = await adoptDefaultPersonalConnection(context, {
				userId,
				providerId: input.appId,
			});
			const adopted = existing.find(
				(row) =>
					row.providerId === input.appId &&
					row.tokenIds.includes(grant.tokenId),
			);
			if (adopted)
				return {
					id: adopted.id,
					appId: adopted.providerId,
					label: adopted.label,
				};
			const slot = await createConnectionInstanceRecord(context.db, {
				id: crypto.randomUUID(),
				ownerUserId: userId,
				providerId: input.appId,
				label: input.label,
			});
			const recorded = await recordConnectionGrant(context.db, {
				owner,
				id: slot.id,
				providerId: input.appId,
				tokenId: grant.tokenId,
				tokenSub: grant.tokenSub,
			});
			if (!recorded.length)
				throw createError(
					ErrorCodes.CONFLICT,
					"Account identity changed during adoption",
				);
			return { id: slot.id, appId: slot.providerId, label: slot.label };
		}
		const instance = await createConnectionInstanceRecord(context.db, {
			id: crypto.randomUUID(),
			ownerUserId: userId,
			...(input.scope === "tenant" ? { organizationId: orgId } : {}),
			allowedResources: input.allowedResources,
			providerId: input.appId,
			label: input.label,
		});
		return {
			id: instance.id,
			appId: instance.providerId,
			label: instance.label,
		};
	});

export const renameConnectionInstance = authedOs.renameConnectionInstance
	.use(AUTHZ.appsRead)
	.handler(async ({ context, input }) => {
		requireOrgId(context);
		const rows = await renameConnectionInstanceRecord(
			context.db,
			connectionOwner(context, input.scope),
			input.id,
			input.label,
		);
		if (!rows.length)
			throw createError(ErrorCodes.NOT_FOUND, "Account not found");
		return { success: true as const };
	});

/** Org admin override of "check each person's access" on one organization account. */
export const setConnectionAccessCheck = authedOs.setConnectionAccessCheck
	.use(AUTHZ.appsRead)
	.handler(async ({ context, input }) => {
		// Organization accounts only; requires integrations:manage.
		connectionOwner(context, "tenant");
		const owner = { organizationId: requireOrgId(context) };
		const instance = (await listConnectionInstances(context.db, owner)).find(
			(row) => row.id === input.id,
		);
		if (!instance) throw createError(ErrorCodes.NOT_FOUND, "Account not found");
		const organization = await getOrganizationById(
			context.db,
			owner.organizationId,
		);
		const overrides = (
			organization?.metadata?.connectionAccessChecks ?? []
		).filter((entry) => entry.connectionInstanceId !== instance.id);
		const connectionAccessChecks =
			input.checkEachPersonsAccess === null
				? overrides
				: [
						...overrides,
						{
							connectionInstanceId: instance.id,
							checkEachPersonsAccess: input.checkEachPersonsAccess,
						},
					];
		const updated = await updateOrganizationMetadata(
			context.db,
			owner.organizationId,
			{ connectionAccessChecks },
		);
		const provider = await getConnectionProviderByDescopeAppId(
			context.db,
			instance.providerId,
		);
		return resolveConnectionAccessCheck(updated.metadata, instance.id, {
			appId: instance.providerId,
			category: provider?.category,
		});
	});

/** Called by the authenticated OS Worker before it creates an account-bound intent. */
export const preparePersonalConnection = authedOs.preparePersonalConnection
	.use(AUTHZ.appsRead)
	.handler(async ({ context, input }) => {
		const orgId = requireOrgId(context);
		const instance = await getConnectionInstance(
			context.db,
			connectionOwner(context, input.scope),
			input.connectionInstanceId,
			input.appId,
		);
		if (!instance) throw createError(ErrorCodes.NOT_FOUND, "Account not found");
		const references = await collectReferencedProviders(context.db, orgId);
		if (!references.ids.has(input.appId))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Provider is not installed in this workspace",
			);
		const provider = (await readConnectionProviders(context)).data.find(
			(p) => p.appId === input.appId,
		);
		if (
			!provider ||
			connectionAccountMode(provider).mode !== "multiple" ||
			!provider.supportedScopes.includes(input.scope)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Provider does not support named OAuth accounts",
			);
		const scopes = await resolveConnectionConsentScopes({
			db: context.db,
			orgId,
			providerId: input.appId,
			requestedScopes: input.scopes,
		});
		return {
			externalIdentifier: `tedix_${instance.id}`,
			userId: requireUserId(context),
			scopes: namedConnectionConsentScopes(scopes, provider),
		};
	});
