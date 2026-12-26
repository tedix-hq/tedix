import type {
	ConnectionInventory,
	ConnectionInventoryInput,
} from "@tedix/api-contract/schemas/connection-inventory";
import { ConnectionProviderSchema } from "@tedix/api-contract/schemas/connections";
import {
	getAppByIdForOrganization,
	getAppMetadataJson,
} from "@tedix/db/queries/app-records";
import { listConnectionInstances } from "@tedix/db/queries/connection-instances";
import {
	buildConnectionProviderMaps,
	listConnectionProviders,
} from "@tedix/db/queries/connection-providers";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { readPersonalAccountProblems } from "@tedix/db/queries/personal-connection-records";
import {
	getDescopeManagement,
	isLocalWithoutDescope,
} from "../../../lib/descope-management";
import { requireOrgId } from "../../org-scope";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { readConnectionProviders } from "./provider-read";
import { requireUserId } from "./connection-tenant-resolution";
import { foldDefaultAccounts, type AppPin } from "./inventory-accounts";
import { readDefaultInventoryAccounts } from "./inventory-default-accounts";
import { readNamedInventoryAccounts } from "./inventory-named-accounts";
import { assembleInventoryPage } from "./inventory-page";
import { collectReferencedProviders } from "./provider-references";

export async function readConnectionsOverview(
	context: BaseContext,
	input: ConnectionInventoryInput,
	providerIds?: ReadonlySet<string>,
): Promise<ConnectionInventory> {
	const organizationId = requireOrgId(context);
	if (
		input.scope === "my_accounts" &&
		(context.authType !== "user" || !context.userId || context.tediId)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"My accounts requires the signed-in account owner",
		);
	if (input.scope === "personal" && !context.user?.sub)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Personal scope requires the signed-in member",
		);
	const userId =
		input.scope === "organization" ? undefined : requireUserId(context);
	const scope = userId ? "user" : "tenant";
	const descope = !isLocalWithoutDescope(context.env);
	const check = input.accountChecks !== "later";
	const referencesRead = collectReferencedProviders(context.db, organizationId);
	const templatesRead = listConnectionProviders(context.db);
	const [catalog, references, org, templates, instances, problems] =
		await Promise.all([
			descope
				? readConnectionProviders(context, {
						forDisplay: !check,
						references: referencesRead,
						templates: templatesRead,
					})
				: { data: [] },
			referencesRead,
			getOrganizationById(context.db, organizationId),
			templatesRead,
			listConnectionInstances(
				context.db,
				userId ? { userId } : { organizationId },
			),
			!check && userId ? readPersonalAccountProblems(context.db, userId) : null,
		]);
	const { byDescopeAppId: templateByAppId } =
		buildConnectionProviderMaps(templates);
	const client = descope ? getDescopeManagement(context.env, true) : null;
	const providers = catalog.data
		.map((provider) => ConnectionProviderSchema.parse(provider))
		.filter(
			(provider) =>
				(!input.providerId || provider.appId === input.providerId) &&
				(!input.providerTemplateId ||
					templateByAppId.get(provider.appId)?.id ===
						input.providerTemplateId) &&
				(!providerIds || providerIds.has(provider.appId)) &&
				provider.supportedScopes.includes(scope),
		);
	const tenantId = org?.descopeTenantId;
	const { defaultRows, defaultTokenIds } = await readDefaultInventoryAccounts(
		context,
		{
			organizationId,
			userId,
			tenantId,
			client,
			providers,
			references,
			instances,
			providerId: input.providerId,
			providerIds,
			check,
			// Accounts with a recorded problem are enough for this list.
			readRecord: check || input.status !== "attention",
			problems,
			everyProvider:
				!input.providerId && !input.providerTemplateId && !providerIds,
		},
	);

	// App id -> the provider and account slot its MCP config pins, read once.
	const appPins = new Map<string, Promise<AppPin>>();
	const appPin = (appId: string) => {
		let pin = appPins.get(appId);
		if (!pin) {
			pin = getAppByIdForOrganization(context.db, appId, organizationId).then(
				(app) => {
					const config = app ? getAppMetadataJson(app)?.mcpConfig : undefined;
					return {
						providerId: config?.connectionProviderId,
						connectionInstanceId: config?.connectionInstanceId,
					};
				},
			);
			appPins.set(appId, pin);
		}
		return pin;
	};
	const namedRows = await readNamedInventoryAccounts(context, {
		organizationId,
		userId,
		tenantId,
		organizationMetadata: org?.metadata,
		providers,
		references,
		instances,
		templateByAppId,
		appPin,
		check,
		problems,
	});
	const namedProviders = new Set(
		instances.map((instance) => instance.providerId),
	);
	const defaultReferenceAppIds = new Set(
		defaultRows.flatMap((row) =>
			namedProviders.has(row.provider.appId)
				? row.references.map((reference) => reference.appId)
				: [],
		),
	);
	const connectedNamedProviders = new Set(
		instances.flatMap((instance) =>
			instance.tokenIds.length ? [instance.providerId] : [],
		),
	);
	// A personal default sign-in can be adopted by a named account. Shared
	// defaults are separate from named accounts even before a live check.
	const listedDefaults =
		check || scope === "tenant"
			? defaultRows
			: defaultRows.filter(
					({ provider, hasStoredGrant, recordedState }) =>
						!namedProviders.has(provider.appId) ||
						recordedState !== undefined ||
						(hasStoredGrant && !connectedNamedProviders.has(provider.appId)),
				);
	const accounts = foldDefaultAccounts([...listedDefaults, ...namedRows], {
		instances,
		defaultTokenIds,
		pins: new Map(
			await Promise.all(
				[...defaultReferenceAppIds].map(
					async (appId) => [appId, await appPin(appId)] as const,
				),
			),
		),
	});
	return assembleInventoryPage(context, input, {
		organizationId,
		accounts,
		references,
		ownedInstances: new Set(instances.map((instance) => instance.id)),
		instancesTruncated: instances.length === 100,
	});
}
