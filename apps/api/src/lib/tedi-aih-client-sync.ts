import type { TediAppAssignmentRole } from "@tedix/api-contract/schemas/tedi-app-assignments";
import {
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
	getDescopeMcpServerClientSecret,
	type McpServerClientCreateParams,
	type McpServerClientRecord,
	searchDescopeMcpServerClients,
	updateDescopeMcpServerClient,
} from "@tedix/auth/aih-client";
import type { AihEnv } from "@tedix/auth/aih-config";
import { loadDescopeMcpServer } from "@tedix/auth/aih-mcp-server";
import {
	ATTR_ENTITY_TYPE,
	ATTR_TEDI_ID,
	buildTediLoginId,
	ENTITY_TYPE_TEDI,
} from "@tedix/auth/tedi-identity";
import { getManagementClient } from "@tedix/auth/client";
import type { DbClient } from "@tedix/db/client";
import type { App } from "@tedix/db/schema/apps";
import {
	constrainToApprovedMcpServerScopes,
	diffScopes,
	getDescopeMcpResourceId,
	normalizeScopes,
	resolveTediAihClientScopesForApp,
	scopesEqual,
} from "./tedi-aih-scopes";
import {
	checkAihCredentialSecrets,
	deleteAihCredentialSecrets,
	storeAihCredentials,
} from "./tedi-aih-secrets";

type TediAihClientIdentity = {
	id: string;
	name: string;
	slug: string;
	descopeUserId?: string | null;
	mcpCapabilityProfile?: string | null;
};

type DescopeSubjectRecord = {
	userId?: string;
	loginIds?: string[];
	customAttributes?: Record<string, unknown>;
};

export interface TediDescopeSubjectAttestation {
	source: "descope_management_api";
	subjectId: string;
	subjectIdMatches: boolean;
	expectedLoginId: string;
	loginIdPresent: boolean;
	entityTypeMatches: boolean;
	tediIdMatches: boolean;
	verified: boolean;
	checkedAt: string;
}

type TediAihClientSyncStatus = "created" | "updated" | "deleted" | "skipped";

export interface TediAihClientSyncResult {
	status: TediAihClientSyncStatus;
	appId: string;
	appSlug: string;
	tediId: string;
	mcpServerId?: string;
	clientId?: string;
	scopes: string[];
	secretNames?: {
		clientIdName: string;
		clientSecretName: string;
	};
	reason?: string;
}

export interface TediAihClientAccessValidationResult {
	status: "valid" | "invalid" | "skipped";
	ok: boolean;
	appId: string;
	appSlug: string;
	tediId: string;
	role: TediAppAssignmentRole;
	mcpServerId?: string;
	clientId?: string;
	clientName: string;
	expectedScopes: string[];
	clientScopes: string[];
	missingScopes: string[];
	extraScopes: string[];
	secrets: {
		appClientId: boolean;
		appClientSecret: boolean;
		resourceClientId: boolean;
		resourceClientSecret: boolean;
	};
	identity: TediDescopeSubjectAttestation;
	evidenceRefs: string[];
	reason?: string;
}

export async function attestTediDescopeSubject(
	env: AihEnv,
	tedi: TediAihClientIdentity,
): Promise<TediDescopeSubjectAttestation> {
	const expectedSubjectId = tedi.descopeUserId?.trim() ?? "";
	const expectedLoginId = buildTediLoginId(tedi.slug);
	let subject: DescopeSubjectRecord | null = null;
	if (expectedSubjectId) {
		const response =
			await getManagementClient(env).management.user.loadByUserId(
				expectedSubjectId,
			);
		if (response.ok && response.data) {
			subject = response.data as DescopeSubjectRecord;
		}
	}

	const subjectId = subject?.userId ?? expectedSubjectId;
	const subjectIdMatches =
		Boolean(expectedSubjectId) && subject?.userId === expectedSubjectId;
	const loginIdPresent = subject?.loginIds?.includes(expectedLoginId) ?? false;
	const entityTypeMatches =
		subject?.customAttributes?.[ATTR_ENTITY_TYPE] === ENTITY_TYPE_TEDI;
	const tediIdMatches = subject?.customAttributes?.[ATTR_TEDI_ID] === tedi.id;
	return {
		source: "descope_management_api",
		subjectId,
		subjectIdMatches,
		expectedLoginId,
		loginIdPresent,
		entityTypeMatches,
		tediIdMatches,
		verified:
			subjectIdMatches && loginIdPresent && entityTypeMatches && tediIdMatches,
		checkedAt: new Date().toISOString(),
	};
}

function getTediClientName(
	tedi: Pick<TediAihClientIdentity, "id" | "slug">,
): string {
	return `tedi:${tedi.slug}:${tedi.id}`;
}

async function findExistingTediClient(params: {
	env: AihEnv;
	mcpServerId: string;
	tedi: TediAihClientIdentity;
}): Promise<McpServerClientRecord | undefined> {
	const clientName = getTediClientName(params.tedi);
	const clientsByName = await searchDescopeMcpServerClients(params.env, {
		mcpServerId: params.mcpServerId,
		name: clientName,
	});
	return clientsByName.find((client) => client.name === clientName);
}

function getClientId(client: McpServerClientRecord): string | null {
	return client.clientId ?? client.client_id ?? null;
}

async function syncDescopeClient(
	env: AihEnv,
	client: McpServerClientCreateParams,
	existing: McpServerClientRecord | undefined,
) {
	if (existing && scopesEqual(existing.scopes, client.scopes)) {
		await updateDescopeMcpServerClient(env, { id: existing.id, ...client });
		const clientId = getClientId(existing);
		if (!clientId) {
			throw new Error(
				`AIH client ${existing.id} for ${client.name} is missing clientId`,
			);
		}
		const clientSecret = await getDescopeMcpServerClientSecret(env, {
			id: existing.id,
			mcpServerId: client.mcpServerId,
		});
		return { clientId, clientSecret };
	}
	if (existing) {
		await deleteDescopeMcpServerClient(env, {
			id: existing.id,
			mcpServerId: client.mcpServerId,
		});
	}
	return createDescopeMcpServerClient(env, client);
}

export async function ensureTediAihClientForApp(params: {
	env: AihEnv;
	db: DbClient;
	masterKey: string;
	tedi: TediAihClientIdentity;
	app: App;
	role: TediAppAssignmentRole;
	createdBy?: string | null;
}): Promise<TediAihClientSyncResult> {
	const { env, db, masterKey, tedi, app, role, createdBy } = params;
	const mcpServerId = getDescopeMcpResourceId(app);
	const desiredScopes = resolveTediAihClientScopesForApp({ app, role, tedi });
	const subject = { appId: app.id, appSlug: app.slug, tediId: tedi.id };

	if (!mcpServerId) {
		return {
			status: "skipped",
			...subject,
			scopes: desiredScopes,
			reason: "App has no mcpConfig.descopeResourceId",
		};
	}
	const server = await loadDescopeMcpServer(env, mcpServerId);
	const scopes = constrainToApprovedMcpServerScopes(
		desiredScopes,
		server.approvedScopes,
	);

	const clientName = getTediClientName(tedi);
	const existing = await findExistingTediClient({ env, mcpServerId, tedi });
	const { clientId, clientSecret } = await syncDescopeClient(
		env,
		{
			name: clientName,
			mcpServerId,
			scopes,
			tags: [`tedi:${tedi.id}`, `app:${app.slug}`],
		},
		existing,
	);
	const secretNames = await storeAihCredentials({
		db,
		masterKey,
		tediId: tedi.id,
		appSlug: app.slug,
		mcpServerId,
		clientId,
		clientSecret,
		createdBy,
	});

	return {
		status: existing ? "updated" : "created",
		...subject,
		mcpServerId,
		clientId,
		scopes,
		secretNames,
	};
}

export async function validateTediAihClientForApp(params: {
	env: AihEnv;
	db: DbClient;
	masterKey: string;
	tedi: TediAihClientIdentity;
	app: App;
	role: TediAppAssignmentRole;
	identity?: TediDescopeSubjectAttestation;
}): Promise<TediAihClientAccessValidationResult> {
	const { env, db, masterKey, tedi, app, role } = params;
	const identity =
		params.identity ?? (await attestTediDescopeSubject(env, tedi));
	const evidenceRefs = [
		`descope-user://${encodeURIComponent(identity.subjectId)}`,
		`tedi://${tedi.id}`,
	];
	const mcpServerId = getDescopeMcpResourceId(app);
	const desiredScopes = resolveTediAihClientScopesForApp({ app, role, tedi });
	const subject = {
		appId: app.id,
		appSlug: app.slug,
		tediId: tedi.id,
		role,
		clientName: getTediClientName(tedi),
		identity,
		evidenceRefs,
	};

	if (!mcpServerId) {
		return {
			status: "skipped",
			ok: false,
			...subject,
			expectedScopes: desiredScopes,
			clientScopes: [],
			missingScopes: desiredScopes,
			extraScopes: [],
			secrets: {
				appClientId: false,
				appClientSecret: false,
				resourceClientId: false,
				resourceClientSecret: false,
			},
			reason: "App has no mcpConfig.descopeResourceId",
		};
	}
	const server = await loadDescopeMcpServer(env, mcpServerId);
	const expectedScopes = constrainToApprovedMcpServerScopes(
		desiredScopes,
		server.approvedScopes,
	);

	const existing = await findExistingTediClient({ env, mcpServerId, tedi });
	const clientScopes = normalizeScopes(existing?.scopes);
	const { missingScopes, extraScopes } = diffScopes({
		expected: expectedScopes,
		actual: clientScopes,
	});

	const clientId = existing ? getClientId(existing) : null;
	const { secrets, hasSecrets, credentialsMatch, credentialsUnreadable } =
		await checkAihCredentialSecrets({
			env,
			db,
			masterKey,
			tediId: tedi.id,
			appSlug: app.slug,
			mcpServerId,
			client: existing ? { id: existing.id, clientId } : undefined,
		});
	const hasExpectedScopes =
		missingScopes.length === 0 && extraScopes.length === 0;
	const accessOk =
		Boolean(existing) && hasExpectedScopes && hasSecrets && credentialsMatch;
	const ok = accessOk && identity.verified;

	return {
		status: ok ? "valid" : "invalid",
		ok,
		...subject,
		mcpServerId,
		clientId: clientId ?? undefined,
		expectedScopes,
		clientScopes,
		missingScopes,
		extraScopes,
		secrets,
		reason: ok
			? undefined
			: !identity.verified
				? "Descope subject does not match the canonical tedi identity"
				: !existing
					? "No matching Descope AIH client found"
					: !hasExpectedScopes
						? "Descope AIH client scopes do not match expected assignment scopes"
						: !hasSecrets
							? "One or more tedi AIH credential secrets are missing"
							: credentialsUnreadable
								? "Stored tedi AIH credentials cannot be decrypted with the configured master key"
								: "Stored tedi AIH credentials do not match the live Descope client",
	};
}

export async function deleteTediAihClientForApp(params: {
	env: AihEnv;
	db: DbClient;
	tedi: TediAihClientIdentity;
	app: App;
}): Promise<TediAihClientSyncResult> {
	const { env, db, tedi, app } = params;
	const mcpServerId = getDescopeMcpResourceId(app);
	const scopes = resolveTediAihClientScopesForApp({
		app,
		role: "observer",
		tedi,
	});
	const subject = { appId: app.id, appSlug: app.slug, tediId: tedi.id };

	if (!mcpServerId) {
		return {
			status: "skipped",
			...subject,
			scopes,
			reason: "App has no mcpConfig.descopeResourceId",
		};
	}

	const existing = await findExistingTediClient({ env, mcpServerId, tedi });
	if (existing) {
		await deleteDescopeMcpServerClient(env, { id: existing.id, mcpServerId });
	}
	await deleteAihCredentialSecrets({
		db,
		tediId: tedi.id,
		appSlug: app.slug,
		mcpServerId,
	});

	return {
		status: existing ? "deleted" : "skipped",
		...subject,
		mcpServerId,
		scopes: [],
		reason: existing ? "AIH client deleted" : "No matching AIH client found",
	};
}
