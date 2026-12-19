import {
	getDescopeManagement,
	isLocalWithoutDescope,
} from "../../../lib/descope-management";
import { ConnectionProviderSchema } from "@tedix/api-contract/schemas/connections";
import { projectConnectionCapabilities } from "@tedix/api-contract/utils/connection-capabilities";
import type {
	ConnectionInventory,
	ConnectionInventoryInput,
	ConnectionInventoryRow,
} from "@tedix/api-contract/schemas/connection-inventory";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import {
	buildConnectionProviderMaps,
	listConnectionProviders,
} from "@tedix/db/queries/connection-providers";
import { resolveConnectionAccessCheck } from "../../../services/connection-access-check";
import { requireOrgId } from "../../org-scope";
import { listConnectionInstances } from "@tedix/db/queries/connection-instances";
import {
	getAppByIdForOrganization,
	getAppMetadataJson,
} from "@tedix/db/queries/app-records";
import { requireUserId } from "./connection-tenant-resolution";
import { fetchNamedConnection } from "./connection-candidates";
import { listUpstreamHealthByApp } from "@tedix/db/queries/mcp-upstream-health";
import { collectReferencedProviders } from "./provider-references";
import { mapConnectionRecord } from "./url-and-scopes";
import { readConnectionProviders } from "./connection-providers-read";
import { defaultTenantCredentialReference } from "../../../services/default-connection-reference";
import {
	foldDefaultAccounts,
	isInventoryProviderVisible,
	isInventoryVerified,
	type AppPin,
	type InventoryAccount,
} from "./inventory-accounts";
import {
	summarizeCredential,
	type CredentialResponse,
} from "./credential-summary";
import {
	addPersonalOrganizationUsage,
	personalAccountUsage,
	readGoogleAccountEmail,
} from "./personal-account-usage";

/**
 * How long this isolate remembers that Descope stores no token for one
 * account and app. One page asks for the overview several times within
 * seconds, and each ask would repeat the same lookup for every app. Kept short
 * because a person who connects the app right after a miss is shown it as not
 * connected until this passes.
 */
const MISSING_TOKEN_MEMORY_MS = 15_000;
const MISSING_TOKEN_MEMORY_LIMIT = 2_000;
const missingTokenUntil = new Map<string, number>();

function rememberedMissingToken(key: string, now: number): boolean {
	const until = missingTokenUntil.get(key);
	if (until === undefined) return false;
	if (until > now) return true;
	missingTokenUntil.delete(key);
	return false;
}

function rememberMissingToken(key: string, now: number): void {
	if (missingTokenUntil.size >= MISSING_TOKEN_MEMORY_LIMIT) {
		for (const [entry, until] of missingTokenUntil)
			if (until <= now) missingTokenUntil.delete(entry);
		if (missingTokenUntil.size >= MISSING_TOKEN_MEMORY_LIMIT)
			missingTokenUntil.clear();
	}
	missingTokenUntil.set(key, now + MISSING_TOKEN_MEMORY_MS);
}

export async function readConnectionsOverview(
	context: BaseContext,
	input: ConnectionInventoryInput,
	providerIds?: ReadonlySet<string>,
): Promise<ConnectionInventory> {
	const organizationId = requireOrgId(context);
	const myAccounts = input.scope === "my_accounts";
	if (
		myAccounts &&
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
	const [catalog, references, org, templates] = await Promise.all([
		descope ? readConnectionProviders(context) : { data: [] },
		collectReferencedProviders(context.db, organizationId, {
			includeToolReferences: true,
		}),
		getOrganizationById(context.db, organizationId),
		listConnectionProviders(context.db),
	]);
	const { byDescopeAppId: templateByAppId } =
		buildConnectionProviderMaps(templates);
	const client = descope ? getDescopeManagement(context.env, true) : null;
	const providers = catalog.data
		.map((provider) => ConnectionProviderSchema.parse(provider))
		.filter(
			(p) =>
				(!input.providerId || p.appId === input.providerId) &&
				(!providerIds || providerIds.has(p.appId)) &&
				p.supportedScopes.includes(scope),
		);
	const rows: InventoryAccount[] = [];
	const defaultTokenIds = new Map<string, string>();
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
	let instancesTruncated = false;
	// Bound concurrency without serializing every provider request. Each request has a deadline.
	let cursor = 0;
	await Promise.all(
		Array.from({ length: Math.min(6, providers.length) }, async () => {
			for (;;) {
				const provider = providers[cursor++];
				if (!provider) return;
				let credential: ReturnType<typeof summarizeCredential> = {
					state: "unknown",
					expiresAt: null,
					scopes: [],
				};
				let timer: ReturnType<typeof setTimeout> | undefined;
				let token: CredentialResponse["data"];
				const missKey =
					scope === "user"
						? `user:${userId}:${provider.appId}`
						: `tenant:${org?.descopeTenantId}:${provider.appId}`;
				try {
					if (rememberedMissingToken(missKey, Date.now())) {
						credential = { state: "missing", expiresAt: null, scopes: [] };
					} else if (client && (scope === "user" || org?.descopeTenantId)) {
						const operation =
							scope === "user"
								? client.management.outboundApplication.fetchToken(
										provider.appId,
										userId!,
										undefined,
										{ forceRefresh: false },
									)
								: client.management.outboundApplication.fetchTenantToken(
										provider.appId,
										org!.descopeTenantId!,
										{ forceRefresh: false },
									);
						const response: CredentialResponse = await Promise.race([
							operation,
							new Promise<never>((_, reject) => {
								timer = setTimeout(
									() => reject(new Error("Credential inspection timed out")),
									8000,
								);
							}),
						]);
						credential = summarizeCredential(
							response,
							Date.now(),
							scope === "user",
						);
						if (credential.state === "present") token = response.data;
						else if (credential.state === "missing" && !response.ok)
							rememberMissingToken(missKey, Date.now());
					}
				} catch {
					console.warn("[connections] Credential inspection unavailable");
				} finally {
					if (timer) clearTimeout(timer);
				}
				const appReferences = references.references.get(provider.appId) ?? [];
				if (
					!isInventoryProviderVisible(
						credential.state,
						appReferences.length > 0,
						!!input.providerId || !!providerIds?.has(provider.appId),
					)
				)
					continue;
				// Only a personal default login can be adopted by a named slot.
				if (scope === "user" && token?.id)
					defaultTokenIds.set(provider.appId, token.id);
				rows.push({
					provider,
					...(scope === "tenant" &&
					provider.connectionType === "api_key" &&
					token &&
					credential.state === "present"
						? {
								selectedCredential:
									(await defaultTenantCredentialReference({
										masterKey: context.env.SECRETS_MASTER_KEY,
										organizationId,
										tenantId: org?.descopeTenantId ?? "",
										providerId: provider.appId,
										token: {
											...token,
											expiresAt: credential.expiresAt ?? undefined,
										},
									})) ?? undefined,
							}
						: {}),
					scope,
					accountState: credential.state,
					accountLabel: scope === "user" ? (context.user?.email ?? null) : null,
					accountEmail: token?.accessToken
						? await readGoogleAccountEmail(token.accessToken, credential.scopes)
						: null,
					isDefault: true,
					connection:
						credential.state === "present" || credential.state === "expired"
							? mapConnectionRecord({
									appId: provider.appId,
									providerName: provider.name,
									status: credential.reconnectNeeded
										? "reconnect_needed"
										: credential.state === "expired"
											? "expired"
											: "connected",
									connectedAt: null,
									tokenExpiresAt: credential.expiresAt,
									scopes: credential.scopes,
									tokenScope: scope,
									...(scope === "user"
										? {
												connectedByUserId: userId,
												connectedByEmail: context.user?.email,
											}
										: {}),
								})
							: null,
					references: appReferences,
					referencesComplete: references.complete,
					access: "not_evaluated",
					health: "not_checked",
				});
			}
		}),
	);
	const owner = scope === "user" ? { userId: userId! } : { organizationId };
	const instances = await listConnectionInstances(context.db, owner);
	{
		instancesTruncated = instances.length === 100;
		let instanceCursor = 0;
		await Promise.all(
			Array.from({ length: Math.min(6, instances.length) }, async () => {
				for (;;) {
					const instance = instances[instanceCursor++];
					if (!instance) return;
					const provider = providers.find(
						(provider) => provider.appId === instance.providerId,
					);
					if (!provider) continue;
					let credential: ReturnType<typeof summarizeCredential> = {
						state: "unknown",
						expiresAt: null,
						scopes: [],
					};
					let accountEmail: string | null = null;
					try {
						const token = await fetchNamedConnection(
							context,
							userId
								? { userId }
								: { organizationId, tenantId: org?.descopeTenantId ?? "" },
							provider.appId,
							instance.id,
							undefined,
							"inventory",
						);
						credential = token
							? summarizeCredential({
									ok: true,
									data: {
										accessToken: token.accessToken,
										accessTokenExpiry: token.expiresAt,
										reconnectNeeded: token.reconnectNeeded,
										scopes: token.scopes,
									},
								})
							: { state: "missing", expiresAt: null, scopes: [] };
						if (token && credential.state === "present")
							accountEmail = await readGoogleAccountEmail(
								token.accessToken,
								credential.scopes,
							);
					} catch {
						// Leaves the row "unknown"; isInventoryVerified reports it.
					}
					const appReferences = [] as ConnectionInventoryRow["references"];
					const bindingTargets = [] as ConnectionInventoryRow["references"];
					for (const reference of references.references.get(provider.appId) ??
						[]) {
						const config = await appPin(reference.appId);
						if (config.providerId === provider.appId) {
							if (
								!bindingTargets.some(
									(target) => target.appId === reference.appId,
								)
							)
								bindingTargets.push(reference);
							if (config.connectionInstanceId === instance.id)
								appReferences.push(reference);
						}
					}
					rows.push({
						provider,
						scope,
						connectionInstanceId: instance.id,
						instanceLabel: instance.label,
						allowedResources: instance.allowedResources,
						accountLabel: instance.label,
						accountEmail,
						isDefault: false,
						accountState: credential.state,
						connection:
							credential.state === "present" || credential.state === "expired"
								? mapConnectionRecord({
										appId: provider.appId,
										providerName: provider.name,
										status: credential.reconnectNeeded
											? "reconnect_needed"
											: credential.state === "expired"
												? "expired"
												: "connected",
										connectedAt: null,
										tokenExpiresAt: credential.expiresAt,
										scopes: credential.scopes,
										tokenScope: scope,
										connectedByUserId: userId,
										connectedByEmail: context.user?.email,
									})
								: null,
						references: appReferences,
						bindingTargets,
						referencesComplete: references.complete,
						...(scope === "tenant"
							? {
									accessCheck: resolveConnectionAccessCheck(
										org?.metadata,
										instance.id,
										{
											appId: provider.appId,
											category: templateByAppId.get(provider.appId)?.category,
										},
									),
								}
							: {}),
						access: "not_evaluated",
						health: "not_checked",
					});
				}
			}),
		);
	}
	const named = new Set(instances.map((instance) => instance.providerId));
	const accounts = foldDefaultAccounts(rows, {
		instances,
		defaultTokenIds,
		pins: new Map(
			await Promise.all(
				[
					...new Set(
						rows.flatMap((row) =>
							!row.connectionInstanceId && named.has(row.provider.appId)
								? row.references.map((reference) => reference.appId)
								: [],
						),
					),
				].map(async (appId) => [appId, await appPin(appId)] as const),
			),
		),
	});
	const verificationComplete =
		!instancesTruncated && isInventoryVerified(accounts);
	const ownedInstances = new Set(instances.map((instance) => instance.id));
	const filtered = accounts
		.map((row) => ({
			...row,
			...(scope === "user"
				? {
						personalUsage: personalAccountUsage(
							row,
							references,
							ownedInstances,
						),
					}
				: {}),
			capabilities: projectConnectionCapabilities(row),
			toolCapabilities:
				references.toolCapabilities.get(row.provider.appId) ?? [],
			toolCapabilitiesComplete:
				references.complete &&
				(references.toolCapabilitiesComplete.get(row.provider.appId) ?? true),
		}))
		.filter(
			(row) =>
				(!myAccounts || Boolean(row.connectionInstanceId || row.connection)) &&
				`${row.provider.name} ${row.instanceLabel ?? ""}`
					.toLowerCase()
					.includes(input.q.toLowerCase()) &&
				(input.status === "all" ||
					(input.status === "attention" &&
						(row.accountState === "missing" ||
							row.accountState === "expired")) ||
					(input.status === "unchecked" &&
						(row.accountState === "restricted" ||
							row.accountState === "unknown")) ||
					(input.status === "in_use" &&
						(row.personalUsage
							? row.personalUsage === "referenced"
							: row.references.length > 0)) ||
					(input.status === "unused" &&
						(row.personalUsage
							? row.personalUsage === "not_used_here"
							: row.referencesComplete && row.references.length === 0))),
		)
		.sort((a, b) => a.provider.name.localeCompare(b.provider.name));
	const rawPage = filtered.slice(input.offset, input.offset + input.limit);
	const upstreamHealth = await listUpstreamHealthByApp(
		context.db,
		organizationId,
		[
			...new Set(
				rawPage.flatMap((row) =>
					[...row.references, ...(row.bindingTargets ?? [])].map(
						(reference) => reference.appId,
					),
				),
			),
		],
	);
	const withHealth = (
		reference: ConnectionInventoryRow["references"][number],
	) => {
		const health = upstreamHealth.get(reference.appId);
		return health ? { ...reference, upstreamHealth: health } : reference;
	};
	const page = rawPage.map((row) => ({
		...row,
		references: row.references.map(withHealth),
		...(row.bindingTargets
			? { bindingTargets: row.bindingTargets.map(withHealth) }
			: {}),
	}));
	return {
		organizationId,
		scope: input.scope,
		observedAt: new Date().toISOString(),
		rows:
			myAccounts && page.length
				? await addPersonalOrganizationUsage(
						context,
						page,
						ownedInstances,
						organizationId,
						references,
					)
				: page,
		total: filtered.length,
		hasMore: input.offset + input.limit < filtered.length,
		verificationComplete,
		referencesComplete: references.complete,
		issues: [
			...(!verificationComplete
				? [
						{
							source: "credentials" as const,
							message:
								"Some accounts could not be verified. Missing rows do not prove that no account exists.",
						},
					]
				: []),
			...(!references.complete
				? [
						{
							source: "references" as const,
							message: "App references could not be completely verified.",
						},
					]
				: []),
		],
	};
}
