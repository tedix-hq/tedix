import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { getUserOrganizationMemberships } from "@tedix/db/queries/member-memberships";
import { listPersonalResourceDelegations } from "@tedix/db/queries/personal-resource-delegations";
import { readPersonalConnectionPolicies } from "@tedix/db/queries/personal-connection-grants";
import type { BaseContext } from "../../orpc";
import { requireUserId } from "./connection-tenant-resolution";
import { collectReferencedProviders } from "./provider-references";

const GOOGLE_SCOPE =
	/^https:\/\/(www\.googleapis\.com\/auth\/|mail\.google\.com\/)/;
const GMAIL_PROFILE_SCOPE =
	/^https:\/\/(mail\.google\.com\/$|www\.googleapis\.com\/auth\/gmail\.(readonly|modify|compose|metadata)$)/;
const EMAIL_SCOPE =
	/^(email|https:\/\/www\.googleapis\.com\/auth\/userinfo\.email)$/;

/**
 * The Google account address behind a token, read live. Only a token granted
 * Google scopes is ever sent to Google; null when Google did not say.
 */
export async function readGoogleAccountEmail(
	accessToken: string,
	scopes: readonly string[],
	fetcher: typeof fetch = fetch,
): Promise<string | null> {
	if (!accessToken || !scopes.some((scope) => GOOGLE_SCOPE.test(scope)))
		return null;
	const endpoints = [
		...(scopes.some((scope) => GMAIL_PROFILE_SCOPE.test(scope))
			? [
					"https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=emailAddress",
				]
			: []),
		...(scopes.some((scope) => EMAIL_SCOPE.test(scope))
			? ["https://openidconnect.googleapis.com/v1/userinfo"]
			: []),
	];
	for (const endpoint of endpoints) {
		try {
			const response = await fetcher(endpoint, {
				headers: { Authorization: `Bearer ${accessToken}` },
				signal: AbortSignal.timeout(5000),
			});
			if (!response.ok) continue;
			const body = (await response.json()) as {
				emailAddress?: unknown;
				email?: unknown;
			};
			const email = body.emailAddress ?? body.email;
			if (typeof email === "string" && /^[^\s@]+@[^\s@]+$/.test(email))
				return email;
		} catch {
			// An address is a label, never a status: a failed read leaves it unknown.
		}
	}
	return null;
}

export function personalAccountUsage(
	row: Pick<
		ConnectionInventoryRow,
		"provider" | "connectionInstanceId" | "isDefault"
	>,
	references: Awaited<ReturnType<typeof collectReferencedProviders>>,
	ownedInstances: ReadonlySet<string>,
): NonNullable<ConnectionInventoryRow["personalUsage"]> {
	const pins = references.personalAccountReferences.get(row.provider.appId);
	if (
		pins &&
		((row.connectionInstanceId && pins.has(row.connectionInstanceId)) ||
			(row.isDefault &&
				[...pins].some((pin) => pin === null || !ownedInstances.has(pin))))
	)
		return "referenced";
	return references.complete ? "not_used_here" : "unknown";
}

export async function addPersonalOrganizationUsage(
	context: BaseContext,
	rows: ConnectionInventoryRow[],
	ownedInstances: ReadonlySet<string>,
	currentOrgId: string,
	currentReferences: Awaited<ReturnType<typeof collectReferencedProviders>>,
): Promise<ConnectionInventoryRow[]> {
	const owner = requireUserId(context);
	const selection =
		context.serviceBindingPrincipal === "mcp-edge"
			? context.user?.tedixSelectedOrganizations
			: undefined;
	const selectedTenants = new Set<string>(
		Array.isArray(selection)
			? selection
					.filter((value): value is string => typeof value === "string")
					.slice(0, 10)
			: [],
	);
	const [memberships, policy] = await Promise.all([
		getUserOrganizationMemberships(context.db, owner, { activeOnly: true }),
		readPersonalConnectionPolicies(context.db, context.userId!),
	]);
	const selected = memberships.filter(
		({ organizationId, descopeTenantId }) =>
			organizationId === currentOrgId ||
			(descopeTenantId && selectedTenants.has(descopeTenantId)),
	);
	const orgs = await Promise.all(
		selected.map(async ({ organizationId, organizationSlug }) => {
			const [references, consents] = await Promise.all([
				organizationId === currentOrgId
					? currentReferences
					: collectReferencedProviders(context.db, organizationId),
				listPersonalResourceDelegations(context.db, {
					organizationId,
					ownerUserId: owner,
					limit: 100,
				}),
			]);
			return { organizationId, organizationSlug, references, consents };
		}),
	);
	const now = Date.now();
	return rows.map((row) => ({
		...row,
		organizationUsage: (row.provider.connectionType === "api_key"
			? orgs.filter(({ organizationId }) => organizationId === currentOrgId)
			: orgs
		).map(({ organizationId, organizationSlug, references, consents }) => {
			const providerId = row.provider.appId;
			const resourceConsents = consents
				.filter(
					(grant) =>
						grant.providerId === providerId &&
						grant.connectionInstanceId === row.connectionInstanceId &&
						!grant.revokedAt &&
						(!grant.expiresAt || Date.parse(grant.expiresAt) > now),
				)
				.map(({ tediId, skillId, skillRevision }) => ({
					tediId,
					skillId,
					skillRevision,
				}));
			return {
				organizationId,
				organizationSlug,
				usage:
					resourceConsents.length > 0
						? "referenced"
						: personalAccountUsage(row, references, ownedInstances),
				providerGrant: policy(organizationId, providerId),
				accountGrant: row.connectionInstanceId
					? policy(organizationId, providerId, row.connectionInstanceId)
					: null,
				resourceConsents,
				resourceConsentsComplete: consents.length < 100,
			};
		}),
	}));
}
