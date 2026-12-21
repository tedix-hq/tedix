import { getManagementClient } from "@tedix/auth/client";
import { fetchTenantConnectionTokenByScopes } from "@tedix/auth/connection-token-scopes";
import {
	type ConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import { fetchNamedConnection } from "../rpc/routers/connections/connection-candidates";
import type { BaseContext } from "../rpc/orpc";

type TokenProjection = {
	expiresAt?: number | string | null;
} | null;

type CanonicalTokenInput = {
	descopeTenantId: string;
	providerId: string;
	connectionScope: "tenant" | "user";
	requiredScopes: string[];
	userId: string | null;
};

type PersonalAccount = Awaited<ReturnType<typeof getConnectionInstance>>;
type PersonalToken = Awaited<ReturnType<typeof fetchNamedConnection>>;
export type PersonalLookup = {
	ownerUserId: string;
	connectionInstanceId: string;
	providerId: string;
	requiredScopes: string[];
};

export type AvailabilityLookups = {
	resolveTenantId?: (
		organizationId: string,
	) => Promise<string | null | undefined>;
	resolveToken?: (input: CanonicalTokenInput) => Promise<TokenProjection>;
	resolvePersonalAccount?: (input: PersonalLookup) => Promise<PersonalAccount>;
	resolvePersonalToken?: (input: PersonalLookup) => Promise<PersonalToken>;
};

export async function resolveCanonicalToken(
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

export function loadPersonalAccount(
	context: BaseContext,
	input: PersonalLookup,
) {
	return getConnectionInstance(
		context.db,
		{ userId: input.ownerUserId },
		input.connectionInstanceId,
		input.providerId,
	);
}

export function fetchPersonalToken(
	context: BaseContext,
	input: PersonalLookup,
) {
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
): AvailabilityLookups {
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
