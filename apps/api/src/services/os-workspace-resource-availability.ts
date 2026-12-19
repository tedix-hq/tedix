import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { fetchNamedConnection } from "../rpc/routers/connections/connection-candidates";
import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import { getManagementClient } from "@tedix/auth/client";
import {
	type ConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import { fetchTenantConnectionTokenByScopes } from "@tedix/auth/connection-token-scopes";
import type { OsWorkspaceResourceAvailabilitySchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import type { z } from "zod";
import type { BaseContext } from "../rpc/orpc";

export type WorkspaceResourceAvailability = z.infer<
	typeof OsWorkspaceResourceAvailabilitySchema
>;

type ResourceConnectionReference = {
	organizationId: string;
	providerId: string;
	connectionScope: "tenant" | "user";
	requiredScopes: string[];
	status: "active" | "removed";
	personalOwnerUserId?: string | null;
	connectionInstanceId?: string | null;
};

type TokenProjection = {
	expiresAt?: number | string | null;
} | null;

type PersonalAccount = Awaited<ReturnType<typeof getConnectionInstance>>;
type PersonalToken = Awaited<ReturnType<typeof fetchNamedConnection>>;
type PersonalLookup = {
	ownerUserId: string;
	connectionInstanceId: string;
	providerId: string;
	requiredScopes: string[];
};

type AvailabilityDependencies = {
	resolveTenantId?: (
		organizationId: string,
	) => Promise<string | null | undefined>;
	resolveToken?: (input: {
		descopeTenantId: string;
		providerId: string;
		connectionScope: "tenant" | "user";
		requiredScopes: string[];
		userId: string | null;
	}) => Promise<TokenProjection>;
	resolvePersonalAccount?: (input: PersonalLookup) => Promise<PersonalAccount>;
	resolvePersonalToken?: (input: PersonalLookup) => Promise<PersonalToken>;
	now?: () => Date;
};

function unavailable(
	status: Exclude<WorkspaceResourceAvailability["status"], "available">,
	reason: string,
	checkedAt: string,
): WorkspaceResourceAvailability {
	return { status, reason, checkedAt };
}

function expirationIsExpiredOrInvalid(
	expiresAt: number | string | null | undefined,
	nowSeconds: number,
): boolean {
	if (expiresAt === undefined || expiresAt === null || expiresAt === 0)
		return false;
	if (typeof expiresAt === "string" && expiresAt.trim() === "") return true;
	const expiration = Number(expiresAt);
	return (
		!Number.isFinite(expiration) ||
		expiration < 0 ||
		(expiration > 0 && expiration <= nowSeconds)
	);
}

export async function resolveWorkspaceResourceAvailability(
	context: BaseContext,
	resource: ResourceConnectionReference,
	dependencies: AvailabilityDependencies = {},
): Promise<WorkspaceResourceAvailability> {
	const now = dependencies.now?.() ?? new Date();
	const checkedAt = now.toISOString();
	if (resource.status !== "active") {
		return unavailable(
			"not_executable",
			"This Workspace resource has been removed.",
			checkedAt,
		);
	}
	// Tedix resources and plain web links require no provider connection.
	if (
		resource.connectionScope === "tenant" &&
		(resource.providerId === "tedix" || resource.providerId === "web")
	) {
		return { status: "available", reason: null, checkedAt };
	}
	try {
		if (resource.connectionScope === "user") {
			if (
				context.authType !== "user" ||
				context.tediId ||
				!resource.personalOwnerUserId ||
				resource.personalOwnerUserId !== context.user?.sub ||
				!resource.connectionInstanceId
			)
				return unavailable(
					"not_executable",
					"This personal resource requires its exact owner or an explicitly admitted background run.",
					checkedAt,
				);
			const personal: PersonalLookup = {
				ownerUserId: resource.personalOwnerUserId,
				connectionInstanceId: resource.connectionInstanceId,
				providerId: resource.providerId,
				requiredScopes: resource.requiredScopes,
			};
			const account = dependencies.resolvePersonalAccount
				? await dependencies.resolvePersonalAccount(personal)
				: await loadPersonalAccount(context, personal);
			if (!account?.tokenIds.length || !account.tokenSub)
				return unavailable(
					"missing_connection",
					"The selected personal account is disconnected.",
					checkedAt,
				);
			const token = dependencies.resolvePersonalToken
				? await dependencies.resolvePersonalToken(personal)
				: await fetchPersonalToken(context, personal);
			if (
				!token?.id ||
				!account.tokenIds.includes(token.id) ||
				token.tokenSub !== account.tokenSub ||
				resource.requiredScopes.some((scope) => !token.scopes?.includes(scope))
			)
				return unavailable(
					"missing_connection",
					"The exact personal account or required scopes changed.",
					checkedAt,
				);
			if (expirationIsExpiredOrInvalid(token.expiresAt, now.getTime() / 1000))
				return unavailable(
					"expired_connection",
					"The selected personal account has expired.",
					checkedAt,
				);
			return { status: "available", reason: null, checkedAt };
		}
		const descopeTenantId = dependencies.resolveTenantId
			? await dependencies.resolveTenantId(resource.organizationId)
			: await getOrganizationDescopeTenantId(
					context.db,
					resource.organizationId,
				);
		if (!descopeTenantId) {
			return unavailable(
				"missing_connection",
				"The organization has no canonical connection tenant.",
				checkedAt,
			);
		}
		const userId = context.descopeUserId ?? context.user?.sub ?? null;
		const token = dependencies.resolveToken
			? await dependencies.resolveToken({
					descopeTenantId,
					providerId: resource.providerId,
					connectionScope: resource.connectionScope,
					requiredScopes: resource.requiredScopes,
					userId,
				})
			: await resolveCanonicalToken(context, {
					descopeTenantId,
					providerId: resource.providerId,
					connectionScope: resource.connectionScope,
					requiredScopes: resource.requiredScopes,
					userId,
				});
		if (!token) {
			return unavailable(
				"missing_connection",
				"Reconnect this app before using the Workspace resource.",
				checkedAt,
			);
		}
		if (
			expirationIsExpiredOrInvalid(
				token.expiresAt,
				Math.floor(now.getTime() / 1000),
			)
		) {
			return unavailable(
				"expired_connection",
				"The backing connection has expired and must be reconnected.",
				checkedAt,
			);
		}
		return { status: "available", reason: null, checkedAt };
	} catch (error) {
		console.error("[Workspace] resource connection check failed", {
			organizationId: resource.organizationId,
			providerId: resource.providerId,
			connectionScope: resource.connectionScope,
			exception: safeExceptionTopology(error),
		});
		return unavailable(
			"check_failed",
			"Connection availability could not be verified; execution is blocked.",
			checkedAt,
		);
	}
}

type CanonicalTokenInput = {
	descopeTenantId: string;
	providerId: string;
	connectionScope: "tenant" | "user";
	requiredScopes: string[];
	userId: string | null;
};

async function resolveCanonicalToken(
	context: BaseContext,
	input: CanonicalTokenInput,
	fetchLatest?: () => Promise<ConnectionToken | null>,
): Promise<TokenProjection> {
	const client = getManagementClient(context.env);
	if (input.connectionScope === "tenant") {
		const latest =
			fetchLatest ??
			(() =>
				fetchTenantConnectionToken(
					client,
					input.providerId,
					input.descopeTenantId,
				));
		return input.requiredScopes.length > 0
			? fetchTenantConnectionTokenByScopes(
					client,
					input.providerId,
					input.descopeTenantId,
					input.requiredScopes,
					latest,
				)
			: latest();
	}
	return null;
}

function loadPersonalAccount(context: BaseContext, input: PersonalLookup) {
	return getConnectionInstance(
		context.db,
		{ userId: input.ownerUserId },
		input.connectionInstanceId,
		input.providerId,
	);
}

function fetchPersonalToken(context: BaseContext, input: PersonalLookup) {
	return fetchNamedConnection(
		context,
		{ userId: input.ownerUserId },
		input.providerId,
		input.connectionInstanceId,
		input.requiredScopes,
	);
}

/** Descope round trips one resource list may have in flight at once. */
const LOOKUP_CONCURRENCY = 4;

function createLimiter(max: number) {
	let active = 0;
	const waiting: Array<() => void> = [];
	return async <T>(task: () => Promise<T>): Promise<T> => {
		if (active < max) active++;
		else await new Promise<void>((resolve) => waiting.push(resolve));
		try {
			return await task();
		} finally {
			// Hand the slot straight to the next waiter so a new caller cannot
			// take it in between.
			const next = waiting.shift();
			if (next) next();
			else active--;
		}
	};
}

function memoize<I, T>(
	key: (input: I) => string,
	run: (input: I) => Promise<T>,
): (input: I) => Promise<T> {
	const results = new Map<string, Promise<T>>();
	return (input) => {
		const k = key(input);
		let result = results.get(k);
		if (!result) {
			result = run(input);
			results.set(k, result);
		}
		return result;
	};
}

function scopeKey(scopes: string[]): string[] {
	return [...new Set(scopes)].sort();
}

/**
 * Request-scoped lookups for checking many resources at once. Resources that
 * share an organization, app, account or scope set reuse one answer, and at
 * most LOOKUP_CONCURRENCY Descope calls run at a time.
 */
export function createWorkspaceResourceAvailabilityLookups(
	context: BaseContext,
): Omit<AvailabilityDependencies, "now"> {
	const limit = createLimiter(LOOKUP_CONCURRENCY);
	const latestTenantToken = memoize(
		(input: { descopeTenantId: string; providerId: string }) =>
			JSON.stringify([input.descopeTenantId, input.providerId]),
		(input) =>
			fetchTenantConnectionToken(
				getManagementClient(context.env),
				input.providerId,
				input.descopeTenantId,
			),
	);
	return {
		resolveTenantId: memoize(
			(organizationId) => organizationId,
			(organizationId) =>
				getOrganizationDescopeTenantId(context.db, organizationId),
		),
		resolveToken: memoize(
			(input) =>
				JSON.stringify([
					input.descopeTenantId,
					input.providerId,
					input.connectionScope,
					scopeKey(input.requiredScopes),
					input.userId,
				]),
			(input) =>
				limit(() =>
					resolveCanonicalToken(context, input, () => latestTenantToken(input)),
				),
		),
		resolvePersonalAccount: memoize(
			(input) =>
				JSON.stringify([
					input.ownerUserId,
					input.connectionInstanceId,
					input.providerId,
				]),
			(input) => loadPersonalAccount(context, input),
		),
		resolvePersonalToken: memoize(
			(input) =>
				JSON.stringify([
					input.ownerUserId,
					input.connectionInstanceId,
					input.providerId,
					scopeKey(input.requiredScopes),
				]),
			(input) => limit(() => fetchPersonalToken(context, input)),
		),
	};
}

/** Check a list of resources with the fewest Descope round trips. */
export function resolveWorkspaceResourceAvailabilities(
	context: BaseContext,
	resources: ResourceConnectionReference[],
): Promise<WorkspaceResourceAvailability[]> {
	const lookups = createWorkspaceResourceAvailabilityLookups(context);
	return Promise.all(
		resources.map((resource) =>
			resolveWorkspaceResourceAvailability(context, resource, lookups),
		),
	);
}
