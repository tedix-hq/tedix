import type { osApi } from "@/lib/api";
import { osQuery, type ClientInput } from "@/lib/os-query-options";

export const MEMBERS_PAGE_SIZE = 25;

export const API_KEYS_PAGE_SIZE = 25;

/** One month of runway to rotate a credential before it expires or goes overdue. */
export const EXPIRING_API_KEYS_WINDOW_DAYS = 30;

/** The caller's durable OS presentation preferences and CAS revision. */
export const userPreferencesQueryOptions = () =>
	osQuery.userSettings.getPreferences.queryOptions({
		input: {},
		staleTime: 60_000,
	});

/** Canonical account-wide profile for the authenticated human. */
export const userProfileQueryOptions = () =>
	osQuery.userProfile.getMine.queryOptions({
		input: {},
		staleTime: 60_000,
	});

/**
 * The organization's human membership, shared by the Team route loader and the
 * Members tab. `organizationId` comes from `operationalContextQueryOptions`
 * (the credential-resolved organization), never from the hostname or a path
 * segment. The complete input — including offset — is part of the generated
 * key, so the loader and the surface must pass identical paging.
 */
export const membersListQueryOptions = (
	input: ClientInput<typeof osApi.members.listMembers>,
) => osQuery.members.listMembers.queryOptions({ input });

export const memberDirectoryQueryOptions = (
	organizationId: string,
	status?: ClientInput<typeof osApi.members.listMembers>["status"],
) =>
	osQuery.members.listMembers.infiniteOptions({
		input: (offset: number) => ({ organizationId, limit: 100, offset, status }),
		initialPageParam: 0,
		getNextPageParam: ({ pagination }) =>
			pagination.hasMore ? pagination.offset + pagination.limit : undefined,
	});

/** One member's live role and saved permission overrides. */
export const memberQueryOptions = (
	input: ClientInput<typeof osApi.members.getMember>,
) => osQuery.members.getMember.queryOptions({ input });

/** The exact MCP capability scopes and what each permits. */
export const capabilityScopesQueryOptions = (organizationId: string) =>
	osQuery.members.listCapabilityScopes.queryOptions({
		input: { organizationId },
		staleTime: Number.POSITIVE_INFINITY,
	});

/** Read-only D1 vs Descope membership comparison for admins. */
export const membershipReconciliationQueryOptions = (
	input: ClientInput<typeof osApi.members.getMembershipReconciliation>,
) => osQuery.members.getMembershipReconciliation.queryOptions({ input });

/**
 * The organization's API keys, shared by the /admin/api-keys route loader and
 * the page. `organizationId` comes from `operationalContextQueryOptions`, never
 * from the hostname or a path segment. The complete input — including offset —
 * is part of the generated key, so the loader and the surface must pass
 * identical paging.
 */
export const apiKeyListQueryOptions = (
	input: ClientInput<typeof osApi.organizations.listApiKeys>,
) => osQuery.organizations.listApiKeys.queryOptions({ input });

/** Keys approaching expiry or overdue for rotation, for the admin banner. */
export const expiringApiKeysQueryOptions = (
	organizationId: string,
	withinDays: number,
) =>
	osQuery.organizations.getExpiringKeys.queryOptions({
		input: { organizationId, withinDays },
	});

/**
 * The organization's own record and effective features, read by
 * /admin/organization. `organizationId` comes from
 * `operationalContextQueryOptions` — never from the hostname or a path
 * segment.
 */
export const organizationDetailQueryOptions = (organizationId: string) =>
	osQuery.organizations.get.queryOptions({ input: { organizationId } });

/** One page of every organization on Tedix; platform admins only. */
export const organizationListQueryOptions = (limit: number, offset: number) =>
	osQuery.organizations.list.queryOptions({ input: { limit, offset } });

/** Outside apps seen for the organization and its stored inbound client list. */
export const organizationInboundClientsQueryOptions = (
	organizationId: string,
) =>
	osQuery.organizations.listInboundClientInventory.queryOptions({
		input: { organizationId },
	});

/** The organization's active Purpose Charter, or null when none is set. */
export const organizationPurposeActiveQueryOptions = () =>
	osQuery.organizationPurpose.getActive.queryOptions({ input: {} });

/** Purpose Charter revision history, newest first. */
export const organizationPurposeRevisionsQueryOptions = (limit = 20) =>
	osQuery.organizationPurpose.listRevisions.queryOptions({ input: { limit } });

/** Live Tedix sign-ins held by this organization's members. */
export const organizationSignInsQueryOptions = (organizationId: string) =>
	osQuery.organizations.listOrganizationMcpSignIns.queryOptions({
		input: { organizationId, limit: 100, offset: 0 },
	});

export const organizationFeaturesQueryOptions = (organizationId: string) =>
	osQuery.organizations.getFeatures.queryOptions({
		input: { organizationId },
	});

/** Descope SSO Setup Suite state for the org's tenant (feature-gated read). */
export const organizationSsoStatusQueryOptions = (organizationId: string) =>
	osQuery.organizations.getSsoStatus.queryOptions({
		input: { organizationId },
	});

/**
 * Audit search. The unfiltered page also sources the facet list, so its key
 * must stay distinct from a narrowed one — encoding the input guarantees it.
 */
export const auditSearchQueryOptions = (
	input: ClientInput<typeof osApi.audit.search>,
) => osQuery.audit.search.queryOptions({ input });

/**
 * The caller's operational context: organization identity plus the
 * credential-derived authority (role, permissions, machine scopes). This is
 * the read every permission-aware surface gates on — the /admin layout
 * prefetches it in its loader and Settings renders it.
 */
export const operationalContextQueryOptions = () =>
	osQuery.userSettings.getContext.queryOptions({
		input: {},
		staleTime: 60_000,
	});

/**
 * The cross-surface workspace directory that drives the launcher picker and the
 * directory-backed `returnTo` trust root. Every member org with its provisioned
 * surfaces (OS/MCP/CMS) and server-built canonical URLs.
 */
export const myWorkspacesDirectoryQueryOptions = (
	input: ClientInput<typeof osApi.directory.listMyWorkspaces> = {
		limit: 50,
		offset: 0,
	},
) => osQuery.directory.listMyWorkspaces.queryOptions({ input });

export const myWorkspacesDirectoryPagesQueryOptions = () =>
	osQuery.directory.listMyWorkspaces.infiniteOptions({
		input: (offset: number) => ({ limit: 100, offset }),
		initialPageParam: 0,
		getNextPageParam: ({ pagination }) =>
			pagination.hasMore ? pagination.offset + pagination.limit : undefined,
	});

/** Optional bounded name lookup; authorization failures retain canonical ID labels. */
export const workExternalPrincipalsQueryOptions = (organizationId: string) =>
	osQuery.externalAgentIdentity.listPrincipals.queryOptions({
		input: { organizationId, limit: 100 },
	});

export const externalAgentPrincipalStatusPagesQueryOptions = (
	organizationId: string,
) =>
	osQuery.externalAgentIdentity.listPrincipalStatusPage.infiniteOptions({
		input: (afterKey: string | undefined) => ({
			organizationId,
			afterKey,
			limit: 100,
		}),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextAfterKey ?? undefined,
	});

/** Sessions of one external agent; owner/admin only, newest first by the API. */
export const externalAgentSessionsQueryOptions = (
	organizationId: string,
	principalId: string,
) =>
	osQuery.externalAgentIdentity.listSessions.queryOptions({
		input: { organizationId, principalId, limit: 50 },
	});

export const disableExternalAgentPrincipalMutationOptions = () =>
	osQuery.externalAgentIdentity.disablePrincipal.mutationOptions();

/** Suspend, retire or reactivate one external agent; owner/admin only. */
export const setExternalAgentPrincipalStatusMutationOptions = () =>
	osQuery.externalAgentIdentity.setPrincipalStatus.mutationOptions();
