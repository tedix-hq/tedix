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
import { readAccountMarks } from "@tedix/db/queries/connection-account-marks";
import { readPersonalAccountOutcomes } from "@tedix/db/queries/personal-connection-records";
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
	const { appId } = input;
	const [
		app,
		catalog,
		references,
		org,
		templates,
		instances,
		outcomes,
		personalLimits,
		personalRefusals,
	] = await Promise.all([
		appId
			? getAppByIdForOrganization(context.db, appId, organizationId)
			: undefined,
		descope
			? readConnectionProviders(context, {
					// One app's page only shows its accounts.
					forDisplay: !check || Boolean(appId),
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
		!check && userId ? readPersonalAccountOutcomes(context.db, userId) : null,
		!check && userId
			? readAccountMarks(context.db, "limited", { userId })
			: null,
		userId ? readAccountMarks(context.db, "refused", { userId }) : null,
	]);
	const problems = outcomes?.problems ?? null;
	const limited = check
		? null
		: new Set(
				personalLimits?.keys() ??
					Object.keys(org?.metadata?.limitedConnections ?? {}),
			);
	const refused =
		personalRefusals ??
		new Map(Object.entries(org?.metadata?.refusedConnections ?? {}));
	const included = app && getAppMetadataJson(app)?.mcpConfig?.aggregateApps;
	const appSlugs = new Set(
		[
			app?.slug,
			...(Array.isArray(included)
				? included.map((entry: { slug?: unknown }) => entry.slug)
				: []),
		].flatMap((slug) =>
			typeof slug === "string" ? [slug.trim().toLowerCase()] : [],
		),
	);
	const usedByApp = (providerId: string) =>
		(references.references.get(providerId) ?? []).some(
			(reference) =>
				reference.appId === appId ||
				appSlugs.has(reference.appSlug.trim().toLowerCase()),
		);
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
				(!appId || usedByApp(provider.appId)) &&
				provider.supportedScopes.includes(scope),
		);
	const tenantId = org?.descopeTenantId;
	// Scope live credential reads before calling the provider. Stored listings
	// still use both kinds of rows to resolve personal account adoption.
	const checkedAccount = check ? input.connectionInstanceId : undefined;
	const { defaultRows, defaultTokenIds } =
		typeof checkedAccount === "string"
			? { defaultRows: [], defaultTokenIds: new Map<string, string>() }
			: await readDefaultInventoryAccounts(context, {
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
					onlyDefaultAccounts: checkedAccount === null,
					// Accounts with a recorded problem are enough for this list.
					readRecord: check || input.status !== "attention",
					problems,
					limited,
					refused,
					everyProvider:
						!input.providerId &&
						!input.providerTemplateId &&
						!providerIds &&
						!appId,
				});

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
		instances:
			checkedAccount === undefined
				? instances
				: instances.filter(({ id }) => id === checkedAccount),
		templateByAppId,
		appPin,
		check,
		problems,
		limited,
		refused,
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
	// A personal default sign-in can be adopted by a named account. Until a check
	// recorded whether it is, beside a connected named account it is unknown.
	// Shared defaults are separate from named accounts even before a live check.
	const listedDefaults =
		check || scope === "tenant"
			? defaultRows
			: defaultRows.map((row) => {
					const named = instances.filter(
						(instance) =>
							instance.providerId === row.provider.appId &&
							instance.tokenIds.length > 0,
					);
					if (!named.length) return row;
					// It says nothing about apps that use a shared or a chosen account.
					const apps = references.personalOnlyApps.get(row.provider.appId);
					const own = {
						...row,
						references: row.references.filter(
							({ appId }) =>
								!row.provider.supportedScopes.includes("tenant") ||
								[...(apps?.get(appId) ?? [])].some(
									(pin) => !pin || !instances.some(({ id }) => id === pin),
								),
						),
					};
					if (
						row.recordedState ||
						row.hasStoredGrant ||
						outcomes?.sharedWith.has(row.provider.appId)
					)
						return own;
					const { hasStoredGrant: _unrecorded, ...unknown } = own;
					const found = named.map(({ id }) => problems?.get(id));
					// Adopted or not, it does not work when no named account does.
					const recordedState = found.includes(undefined)
						? undefined
						: found[0];
					return { ...unknown, ...(recordedState && { recordedState }) };
				});
	const accounts = foldDefaultAccounts([...listedDefaults, ...namedRows], {
		instances,
		defaultTokenIds,
		sharedWith: outcomes?.sharedWith,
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
		// Beside a named account, a default sign-in that is unknown or missing is
		// listed only for the apps of this organization that use it.
		accounts:
			check || scope === "tenant"
				? accounts
				: accounts.filter(
						(row) =>
							row.connectionInstanceId ||
							row.hasStoredGrant ||
							!namedProviders.has(row.provider.appId) ||
							problems?.get(row.provider.appId) === "expired" ||
							(input.scope === "personal" && row.references.length > 0),
					),
		references,
		ownedInstances: new Set(instances.map((instance) => instance.id)),
		instancesTruncated: instances.length === 100,
	});
}
