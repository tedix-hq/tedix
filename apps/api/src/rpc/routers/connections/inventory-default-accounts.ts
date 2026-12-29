import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import { listUserConnectedAppIds } from "@tedix/auth/stored-connection-tokens";
import {
	createPersonalConnections,
	personalConnectionEntry,
	type PersonalAccountOutcome,
	type PersonalAccountProblem,
	readPersonalConnections,
	recordPersonalAccountChecks,
	updatePersonalConnections,
} from "@tedix/db/queries/personal-connection-records";
import {
	createSharedConnections,
	readSharedConnections,
	updateSharedConnections,
} from "@tedix/db/queries/shared-connection-records";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { getDescopeManagement } from "../../../lib/descope-management";
import { defaultTenantCredentialReference } from "../../../services/default-connection-reference";
import type { BaseContext } from "../../orpc";
import {
	summarizeCredential,
	type CredentialResponse,
} from "./credential-summary";
import {
	isInventoryProviderVisible,
	refusedAccount,
	type InventoryAccount,
} from "./inventory-accounts";
import { recallMissingTokens } from "./missing-tokens";
import { readGoogleAccountEmail } from "./personal-account-usage";
import type { ReferencedProviders } from "./provider-credential-profiles";
import {
	leftOutPermissions,
	saveLeftOutPermissions,
} from "./left-out-permissions";
import { mapConnectionRecord } from "./url-and-scopes";

/**
 * How long a missing token is remembered. A person's record can be old: one
 * call lists the apps they hold a token for now, so a new connection is seen
 * at once. Descope has no such list for an organization, so whoever connects
 * an app right after a miss sees it as not connected until this passes.
 */
const MISSING_SECONDS = { user: 3_600, tenant: 15 };

type NamedAccounts = readonly {
	id: string;
	providerId: string;
	tokenIds: readonly string[];
}[];

/**
 * The person's recorded unnamed sign-ins. Without a record, the sign-in
 * provider is asked once which apps the person holds a sign-in for.
 */
export async function readOrListPersonalConnections(
	context: Pick<BaseContext, "db">,
	client: NonNullable<ReturnType<typeof getDescopeManagement>>,
	userId: string,
	instances: NamedAccounts,
) {
	const recorded = await readPersonalConnections(context.db, userId);
	if (recorded) return recorded;
	const held = await listUserConnectedAppIds(client, userId);
	if (!held) return null;
	// The list does not say whether a sign-in belongs to a named account.
	for (const { providerId, tokenIds } of instances)
		if (tokenIds.length) held.delete(providerId);
	try {
		await createPersonalConnections(context.db, userId, [...held]);
	} catch (error) {
		logUnsavedRecord(error);
	}
	return held;
}

function logUnsavedRecord(error: unknown) {
	console.error("[connections] Account record was not saved", {
		exception: safeExceptionTopology(error),
	});
}

/** What a check found for an unnamed account, with the sign-in it returned. */
type UnnamedCheck = {
	state: InventoryAccount["accountState"];
	tokenId?: string;
};

/** Save what a check found, so later pages can list the accounts without one. */
export async function saveChecks(
	context: Pick<BaseContext, "db">,
	owner:
		| { organizationId: string }
		| { userId: string; instances: NamedAccounts },
	recorded: ReadonlySet<string> | null,
	checks: ReadonlyMap<string, UnnamedCheck>,
	everyProvider: boolean,
) {
	const instances = "userId" in owner ? owner.instances : [];
	const sharedWith = new Map<string, string>();
	const checked = new Map(
		[...checks].map(
			([id, { state, tokenId }]): [string, UnnamedCheck["state"]] => {
				const named =
					tokenId && instances.find((row) => row.tokenIds.includes(tokenId));
				if (!named) return [id, state];
				// The sign-in of a named account is recorded with that account.
				sharedWith.set(id, named.id);
				return [id, "missing"];
			},
		),
	);
	const inState = (...states: InventoryAccount["accountState"][]) =>
		[...checked].flatMap(([id, state]) => (states.includes(state) ? [id] : []));
	const connected = inState("present");
	try {
		if (recorded) {
			const change = {
				connected: connected.filter((id) => !recorded.has(id)),
				// A failed check is no evidence, so those accounts stay as recorded.
				disconnected: inState("missing", "expired").filter((id) =>
					recorded.has(id),
				),
			};
			if ("userId" in owner)
				await updatePersonalConnections(context.db, owner.userId, change);
			else
				await updateSharedConnections(context.db, owner.organizationId, change);
		} else if (
			!("userId" in owner) &&
			everyProvider &&
			!inState("unknown").length
		)
			await createSharedConnections(
				context.db,
				owner.organizationId,
				connected,
			);
		if ("userId" in owner)
			await recordPersonalAccountChecks(
				context.db,
				owner.userId,
				new Map<string, PersonalAccountOutcome>([
					...connected.map((id) => [id, null] as const),
					...inState("expired").map((id) => [id, "expired"] as const),
					...inState("missing").map((id) => {
						const namedAccountId = sharedWith.get(id);
						if (namedAccountId) return [id, { namedAccountId }] as const;
						const besideNamed = instances.some(
							(row) => row.providerId === id && row.tokenIds.length > 0,
						);
						return [id, besideNamed ? "missing" : null] as const;
					}),
				]),
			);
	} catch (error) {
		logUnsavedRecord(error);
	}
}

export async function readDefaultInventoryAccounts(
	context: BaseContext,
	{
		organizationId,
		userId,
		tenantId,
		client,
		providers,
		references,
		instances,
		providerId,
		providerIds,
		check,
		onlyDefaultAccounts,
		readRecord,
		problems,
		limited,
		refused,
		everyProvider,
	}: {
		organizationId: string;
		userId: string | undefined;
		tenantId: string | null | undefined;
		client: ReturnType<typeof getDescopeManagement>;
		providers: readonly ConnectionProvider[];
		references: ReferencedProviders;
		/** The owner's named accounts. */
		instances: NamedAccounts;
		providerId?: string;
		providerIds?: ReadonlySet<string>;
		/** False lists the accounts as unknown without asking Descope. */
		check: boolean;
		/** An explicit default-account check does not list the owner's other grants. */
		onlyDefaultAccounts: boolean;
		/** False skips the record of connected accounts. */
		readRecord: boolean;
		/** What the last checks of the person's accounts found. */
		problems: ReadonlyMap<string, PersonalAccountProblem> | null;
		/** The accounts whose last check found a permission missing. */
		limited: ReadonlySet<string> | null;
		/** The accounts their provider no longer accepts, by when that began. */
		refused: ReadonlyMap<string, { since: string }>;
		/** True when `providers` is the whole catalog for this scope. */
		everyProvider: boolean;
	},
) {
	const scope = userId ? "user" : "tenant";
	const account = userId || tenantId;
	const recordedRead =
		!client || !readRecord
			? null
			: userId
				? onlyDefaultAccounts
					? readPersonalConnections(context.db, userId)
					: readOrListPersonalConnections(context, client, userId, instances)
				: tenantId
					? readSharedConnections(context.db, organizationId)
					: null;
	const [missing, connectedApps] =
		check && client && account
			? await Promise.all([
					recallMissingTokens(
						context,
						`${scope}:${account}`,
						MISSING_SECONDS[scope],
					),
					userId && !onlyDefaultAccounts
						? listUserConnectedAppIds(client, userId)
						: null,
				])
			: [undefined, null];
	const recorded = await recordedRead;
	const checked = new Map<string, UnnamedCheck>();
	const leftOut = new Map<string, boolean>();
	// The list names only valid tokens: an app outside it may hold an expired
	// one, so it is skipped only when it was recently seen to hold none.
	const knownMissing = (appId: string) =>
		Boolean(missing?.has(appId)) &&
		(scope === "tenant" ||
			(connectedApps !== null && !connectedApps.has(appId)));
	const rows: InventoryAccount[] = [];
	const defaultTokenIds = new Map<string, string>();
	// Bound concurrency without serializing every provider request. Each request has a deadline.
	let cursor = 0;
	await Promise.all(
		Array.from({ length: Math.min(6, providers.length) }, async () => {
			for (;;) {
				const provider = providers[cursor++];
				if (!provider) return;
				const personalApiKey =
					scope === "user" && provider.connectionType === "api_key";
				const personalTenantId = personalApiKey
					? (tenantId ?? undefined)
					: undefined;
				const entry = personalConnectionEntry(
					provider.appId,
					personalApiKey ? organizationId : undefined,
				);
				let credential: ReturnType<typeof summarizeCredential> = {
					state: "unknown",
					expiresAt: null,
					scopes: [],
				};
				let timer: ReturnType<typeof setTimeout> | undefined;
				let token: CredentialResponse["data"];
				let grantId: string | undefined;
				const remembered = !personalApiKey && knownMissing(provider.appId);
				try {
					if (remembered) {
						credential = { state: "missing", expiresAt: null, scopes: [] };
					} else if (
						check &&
						client &&
						account &&
						(!personalApiKey || personalTenantId)
					) {
						const operation = userId
							? client.management.outboundApplication.fetchToken(
									provider.appId,
									userId,
									personalTenantId,
									{ forceRefresh: false },
								)
							: client.management.outboundApplication.fetchTenantToken(
									provider.appId,
									tenantId!,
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
						if (
							userId &&
							response.data &&
							(response.data.tenantId || undefined) !== personalTenantId
						)
							continue;
						credential = summarizeCredential(
							response,
							Date.now(),
							scope === "user",
						);
						grantId = response.data?.id;
						if (credential.state === "present") token = response.data;
						else if (
							!personalApiKey &&
							credential.state === "missing" &&
							!response.ok
						)
							missing?.add(provider.appId);
					}
				} catch {
					console.warn("[connections] Credential inspection unavailable");
				} finally {
					if (timer) clearTimeout(timer);
				}
				// A remembered miss can be older than a new connection's record.
				if (!remembered)
					checked.set(entry, { state: credential.state, tokenId: grantId });
				if (credential.state === "present")
					leftOut.set(
						entry,
						leftOutPermissions(provider, scope, credential.scopes).length > 0,
					);
				const recordedConnected = check ? undefined : recorded?.has(entry);
				const recordedState = problems?.get(entry);
				const appReferences = references.references.get(provider.appId) ?? [];
				if (
					!isInventoryProviderVisible(
						credential.state,
						appReferences.length > 0 ||
							recordedConnected === true ||
							recordedState !== undefined ||
							refused.has(entry),
						!!providerId || !!providerIds?.has(provider.appId),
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
										tenantId: tenantId ?? "",
										providerId: provider.appId,
										token: {
											...token,
											expiresAt: credential.expiresAt ?? undefined,
										},
									})) ?? undefined,
							}
						: {}),
					scope,
					...(recordedConnected === undefined
						? {}
						: { hasStoredGrant: recordedConnected }),
					...(recordedState && { recordedState }),
					...(limited?.has(entry) && { limitedAccess: true }),
					...refusedAccount(credential.state, refused.get(entry)),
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
	missing?.save();
	if (check && recordedRead)
		await saveChecks(
			context,
			userId ? { userId, instances } : { organizationId },
			recorded,
			checked,
			everyProvider,
		);
	await saveLeftOutPermissions(
		context,
		userId ? { userId } : { organizationId },
		leftOut,
	);
	return { defaultRows: rows, defaultTokenIds };
}
