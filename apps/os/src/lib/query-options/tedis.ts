import { z } from "zod";
import type { osApi } from "@/lib/api";
import { osQuery, type ClientInput } from "@/lib/os-query-options";

export const TEDI_ROSTER_LIMIT = 50;

/** The roster read shared by Team, a tedi's detail route, and gadget runs. */
export const tediRosterQueryOptions = (
	limit: number,
	options: Partial<
		Pick<
			ClientInput<typeof osApi.tedis.list>,
			"offset" | "search" | "status" | "includePrimaryModel" | "sort" | "order"
		>
	> = {},
) =>
	osQuery.tedis.list.queryOptions({
		input: { limit, offset: options.offset ?? 0, ...options },
	});

export const tediRosterPagesQueryOptions = (limit: number) =>
	osQuery.tedis.list.infiniteOptions({
		input: (offset: number) => ({ limit, offset }),
		initialPageParam: 0,
		getNextPageParam: ({ pagination }) =>
			pagination.hasMore ? pagination.offset + pagination.limit : undefined,
	});

/**
 * The tedi names and the chat pickers' roster: the API's maximum page, the
 * same size the workspace composer reads, so every picker offers the same
 * tedis. It is the same request as `tediRosterQueryOptions(100)`.
 */
export const tediNamesQueryOptions = () => tediRosterQueryOptions(100);

export const earnedDelegationProfileQueryOptions = (tediId: string) =>
	osQuery.earnedDelegation.getProfile.queryOptions({ input: { tediId } });

/** Pending promotion and entrustment proposals for one tedi. */
export const earnedDelegationDecisionsQueryOptions = (tediId: string) =>
	osQuery.earnedDelegation.listDecisions.queryOptions({
		input: { tediId, status: "proposed", limit: 25 },
	});

/** Activities the organization can entrust (active ones). */
export const earnedDelegationActivitiesQueryOptions = () =>
	osQuery.earnedDelegation.listActivities.queryOptions({
		input: { status: "active", limit: 100 },
	});

export const tediPermissionsQueryOptions = (tediId: string) =>
	osQuery.earnedDelegation.listPermissions.queryOptions({ input: { tediId } });

/** Policy packs visible to the organization, one row per pack's newest revision. */
export const policyPacksQueryOptions = () =>
	osQuery.controlPlane.listPolicyPacks.queryOptions({
		input: { includeSystem: true },
	});

/** Every revision in the policy pack family of one pinned revision, newest first. */
export const policyPackRevisionsQueryOptions = (policyPackId: string) =>
	osQuery.controlPlane.listPolicyPackRevisions.queryOptions({
		input: { id: policyPackId },
	});

/** Immutable control-plane pin history of one tedi, newest first. */
export const tediPinHistoryQueryOptions = (tediId: string) =>
	osQuery.controlPlane.listTediControlPlaneBindingHistory.queryOptions({
		input: { tediId },
		staleTime: 30_000,
	});

/**
 * Behavior check definitions of the organization. Each carries its `tediId`;
 * the tedi Telemetry tab filters them client-side.
 */
export const behaviorChecksQueryOptions = (organizationId: string) =>
	osQuery.tenantBehavioralEvals.list.queryOptions({
		input: { organizationId, limit: 100 },
		staleTime: 30_000,
	});

/** Most recent runs of one behavior check definition. */
export const behaviorCheckRunsQueryOptions = (
	organizationId: string,
	definitionId: string,
) =>
	osQuery.tenantBehavioralEvals.listRuns.queryOptions({
		input: { organizationId, definitionId, limit: 5 },
		staleTime: 30_000,
	});

/** One behavior check run with its cases and assertion results. */
export const behaviorCheckRunQueryOptions = (
	organizationId: string,
	runId: string,
) =>
	osQuery.tenantBehavioralEvals.getRun.queryOptions({
		input: { organizationId, runId },
	});

/** Definition changes going from revision `id` to revision `otherId`. */
export const policyPackDiffQueryOptions = (id: string, otherId: string) =>
	osQuery.controlPlane.diffPolicyPackRevisions.queryOptions({
		input: { id, otherId },
	});

/** Runtime profiles of the organization, one row per profile's pinned head. */
export const runtimeProfilesQueryOptions = () =>
	osQuery.controlPlane.listRuntimeProfiles.queryOptions({ input: {} });

/** Every revision in the runtime profile family of one revision, newest first. */
export const runtimeProfileRevisionsQueryOptions = (profileId: string) =>
	osQuery.controlPlane.listRuntimeProfileRevisions.queryOptions({
		input: { id: profileId },
	});

/** Config changes going from runtime profile revision `id` to `otherId`. */
export const runtimeProfileDiffQueryOptions = (id: string, otherId: string) =>
	osQuery.controlPlane.diffRuntimeProfileRevisions.queryOptions({
		input: { id, otherId },
	});

export const workspaceTemplateSetDiffQueryOptions = (
	id: string,
	otherId: string,
) =>
	osQuery.controlPlane.diffWorkspaceTemplateSetRevisions.queryOptions({
		input: { id, otherId },
	});

export const runtimeEventsQueryOptions = (
	input: ClientInput<typeof osApi.cognitiveRuntime.listEvents>,
) => osQuery.cognitiveRuntime.listEvents.queryOptions({ input });

/** Older-page reads of one event kind: `before` carries the last `nextBefore`. */
export const runtimeEventsInfiniteOptions = (
	input: Omit<ClientInput<typeof osApi.cognitiveRuntime.listEvents>, "before">,
) =>
	osQuery.cognitiveRuntime.listEvents.infiniteOptions({
		input: (before: string | undefined) => ({ ...input, before }),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextBefore ?? undefined,
	});

/**
 * The admission gate itself, read identically by Settings, the entitlement
 * card, and schedule health — one generated key, one fetch.
 */
export const runtimeEntitlementsQueryOptions = () =>
	osQuery.runtimeEntitlements.get.queryOptions({ input: {} });

/**
 * Organization-scope catalog read: no tedi is named, so the per-tedi tier and
 * runtime filters stay deliberately absent from the input and the key.
 */
export const modelCatalogQueryOptions = (tediId?: string) =>
	osQuery.modelCatalog.list.queryOptions({
		input: { includeDenied: true, ...(tediId ? { tediId } : {}) },
	});

/** Whether a value can name a tedi; tedis.get rejects anything else. */
export const isTediId = (value: string | null | undefined): value is string =>
	z.uuid().safeParse(value).success;

export const tediDetailQueryOptions = (tediId: string) =>
	osQuery.tedis.get.queryOptions({ input: { tediId } });

export const tediSetupQueryOptions = (tediId: string) =>
	osQuery.tedis.getSetup.queryOptions({ input: { tediId }, staleTime: 60_000 });

/** One tedi's operations summary. The array is empty for a paused, errored or provisioning tedi. */
export const tediOperationsSummaryQueryOptions = (tediId: string) =>
	osQuery.tedis.listOperationsSummaries.queryOptions({
		input: { tediIds: [tediId] },
	});

/**
 * Inbox pages are keyed by status so the loader and the filtered surface read
 * the identical cache entry.
 */
export const TEDI_EMAIL_INBOX_LIMIT = 50;

export const tediEmailAddressesQueryOptions = (tediId: string) =>
	osQuery.tediEmail.listAddresses.queryOptions({
		input: { tediId, status: "all" },
	});

export const tediEmailTrustedRecipientsQueryOptions = (tediId: string) =>
	osQuery.tediEmail.listTrustedRecipients.queryOptions({
		input: { tediId },
	});

export const tediEmailInboxQueryOptions = (
	tediId: string,
	status: "open" | "archived" | "spam" | "all" = "open",
) =>
	osQuery.tediEmail.listInbox.infiniteOptions({
		input: (cursor: string | undefined) => ({
			tediId,
			status,
			limit: TEDI_EMAIL_INBOX_LIMIT,
			cursor,
		}),
		initialPageParam: undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
	});

export const tediEmailThreadQueryOptions = (tediId: string, threadId: string) =>
	osQuery.tediEmail.readThread.queryOptions({
		input: { tediId, threadId },
	});

export const tediRuntimeStatusQueryOptions = (tediId: string) =>
	osQuery.tedis.getStatus.queryOptions({ input: { tediId } });

export const tediSecretsQueryOptions = (tediId: string) =>
	osQuery.tediSecrets.list.queryOptions({ input: { tediId } });

export const tediDomainsQueryOptions = (tediId: string) =>
	osQuery.tedis.listCustomDomains.queryOptions({ input: { tediId } });

/**
 * Who changed a tedi's permissions or governance, and when. Only change
 * actions are asked for, so frequent reads on the tedi cannot crowd them out.
 */
export const TEDI_CHANGE_TRAIL_ACTIONS = [
	"tedi.permission.turned_on",
	"tedi.permission.turned_off",
	"tedi.policy_pack.pinned",
	"tedi.governance.updated",
] as const;

export const tediChangeTrailQueryOptions = (tediId: string) =>
	osQuery.audit.getByResource.queryOptions({
		input: {
			resourceType: "tedi",
			resourceId: tediId,
			actions: [...TEDI_CHANGE_TRAIL_ACTIONS],
		},
		staleTime: 30_000,
	});
