import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import * as z from "zod";
import { pollingBackoff } from "@/lib/polling-backoff";
import {
	repositoryInspectionRetryDelay,
	retryRepositoryInspection,
} from "@/lib/work-refresh";
import { createOsInspectionApi, osApi, osWorkListReadApi } from "@/lib/api";
import { readWorkRunSteps, WORK_RUN_STEP_PAGE } from "@/lib/work-run-steps";
import {
	loadAppRuntimeCode,
	type AppRuntimeLoadedCode,
} from "@/lib/app-runtime-code-store";
import type { BillingUsageWindow } from "@tedix/api-contract/schemas/billing";
import type { ListCatalogAppsInput } from "@tedix/api-contract/schemas/catalog-apps";
import type { AppRuntimeCode } from "@tedix/api-contract/schemas/os-app-runtime";
import type {
	OsGadgetManifest,
	OsSidebarPage,
} from "@tedix/api-contract/schemas/os-gadgets";
import type { LearningSubjectKind } from "@tedix/api-contract/schemas/learning-feedback";
import type { KernelTraceBundleFileNameSchema } from "@tedix/api-contract/contracts/harness";
import type { MemoryEntityTypeSchema } from "@tedix/api-contract/contracts/memory-entities";

/**
 * Canonical TanStack Query definitions for every contract-backed OS request.
 * Endpoint identity and the complete validated input are encoded in generated
 * keys. Local-only projections remain explicitly documented beside their
 * projection stores instead of masquerading as API requests.
 */
export const osQuery = createTanstackQueryUtils(osApi);

const inspectionQueries = new Map<
	string,
	ReturnType<typeof createTanstackQueryUtils<typeof osApi>>
>();

/**
 * Reads of a workspace an organization admin is inspecting. Their keys sit
 * under their own `inspection` prefix, so they never share a cache entry with
 * the same read made without an inspection.
 */
export function workspaceInspectionQuery(workspaceId: string) {
	let utils = inspectionQueries.get(workspaceId);
	if (!utils) {
		utils = createTanstackQueryUtils(createOsInspectionApi(workspaceId), {
			path: ["inspection", workspaceId],
		});
		inspectionQueries.set(workspaceId, utils);
	}
	return utils;
}

/**
 * The validated input a contract procedure accepts, mirrored from the client
 * so a factory forwards a call site's exact input without restating an enum
 * the contract already owns. A generated key encodes the complete input, so
 * this type is the cache identity — widening it silently splits or merges
 * cache entries.
 */
type ClientInput<TProcedure extends (...args: never[]) => unknown> =
	NonNullable<Parameters<TProcedure>[0]>;

/** Stable inputs shared by route loaders, components, and realtime invalidation. */
export const ACTIVE_WORKSPACES_INPUT = {
	status: "active" as const,
	limit: 100,
};

export const ARCHIVED_WORKSPACES_INPUT = {
	status: "archived" as const,
	limit: 100,
};

export const ACTIVE_OUTPUT_LIBRARY_INPUT = {
	status: "active" as const,
	limit: 200,
};

export const CANVAS_RESOURCE_LIST_LIMIT = 100;

/**
 * List limits that are part of a generated key's INPUT, so a route loader and
 * its surface must pass the identical number or they warm and read two
 * different cache entries — a loader that silently prefetches the wrong entry
 * is worse than no loader. They live here, beside the other shared inputs,
 * precisely so there is one source of truth to change.
 */
export const BLUEPRINTS_LIST_LIMIT = 100;
export const BLUEPRINT_GALLERY_LIMIT = 100;
export const SKILL_CATALOG_LIMIT = 50;
export const TEDI_ROSTER_LIMIT = 50;
export const SKILL_SCHEDULES_LIMIT = 200;
export const WORKFLOW_DEFINITIONS_LIMIT = 50;
export const MEMBERS_PAGE_SIZE = 25;
export const API_KEYS_PAGE_SIZE = 25;
export const GOALS_PAGE_LIMIT = 100;
/** One month of runway to rotate a credential before it expires or goes overdue. */
export const EXPIRING_API_KEYS_WINDOW_DAYS = 30;

export const workAppsQueryOptions = () =>
	osQuery.osWorkspaces.gadgets.workApps.queryOptions({ input: { limit: 100 } });

export const installedAppQueryOptions = (entry: string) =>
	osQuery.osWorkspaces.gadgets.workApps.queryOptions({
		input: { limit: 1, entry },
	});

/**
 * The app an organization placed on one sidebar page, read on its own so
 * other Work apps can never push it past a list limit.
 */
export const sidebarAppQueryOptions = (page: OsSidebarPage) =>
	osQuery.osWorkspaces.gadgets.workApps.queryOptions({
		input: { limit: 1, sidebar: page },
	});

/**
 * The workspace library's list. `search` filters server-side, so a match is
 * found across every workspace the caller can open — not just the loaded page.
 * Callers sharing the unfiltered list pass nothing and keep the shared key.
 */
export const activeWorkspacesQueryOptions = (search?: string) =>
	osQuery.osWorkspaces.workspaces.list.queryOptions({
		input: { ...ACTIVE_WORKSPACES_INPUT, ...(search ? { search } : {}) },
	});

export const archivedWorkspacesQueryOptions = () =>
	osQuery.osWorkspaces.workspaces.list.queryOptions({
		input: ARCHIVED_WORKSPACES_INPUT,
	});

export const workspaceDetailQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.workspaces.get.queryOptions({ input: { workspaceId } });

export const workspacePreferencesQueryOptions = () =>
	osQuery.osWorkspaces.workspacePreferences.list.queryOptions({ input: {} });

export const blueprintListQueryOptions = (limit: number) =>
	osQuery.osWorkspaces.blueprints.list.queryOptions({ input: { limit } });

export const activeOutputLibraryQueryOptions = () =>
	osQuery.osWorkspaces.outputs.library.queryOptions({
		input: ACTIVE_OUTPUT_LIBRARY_INPUT,
	});

export const archivedOutputLibraryQueryOptions = () =>
	osQuery.osWorkspaces.outputs.library.queryOptions({
		input: { ...ACTIVE_OUTPUT_LIBRARY_INPUT, status: "archived" },
	});

export const canvasOutputLibraryQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.outputs.library.queryOptions({
		input: { workspaceId, limit: CANVAS_RESOURCE_LIST_LIMIT },
	});

export const outputDetailQueryOptions = (outputId: string) =>
	osQuery.osWorkspaces.outputs.get.queryOptions({ input: { outputId } });

/** An image of a saved file, stored or linked. Its bytes do not change, so one read serves every use. */
export const outputImageQueryOptions = (input: {
	workspaceId?: string;
	outputId: string;
	url: string;
}) => ({
	...osQuery.osWorkspaces.outputs.image.queryOptions({ input }),
	staleTime: Number.POSITIVE_INFINITY,
});

/** Canonical Canvas requests shared by the route loader and mounted surface. */
export const canvasGadgetsQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.gadgets.list.queryOptions({
		input: {
			workspaceId,
			status: "active",
			limit: CANVAS_RESOURCE_LIST_LIMIT,
		},
	});

export const canvasOutputsQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.outputs.list.queryOptions({
		input: {
			workspaceId,
			limit: CANVAS_RESOURCE_LIST_LIMIT,
		},
	});

/** Folder paths in use in a workspace's file list, for the folder picker. */
export const workspaceOutputFoldersQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.outputs.listFolders.queryOptions({
		input: { workspaceId },
	});

export const workspaceResourcesQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.resources.list.queryOptions({
		input: { workspaceId, status: "active", limit: 100 },
	});

export const workspaceSchedulesQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.schedules.list.queryOptions({
		input: { workspaceId },
	});

/** The dry-run backfill: skills this workspace's own data says run it. */
export const workspaceSkillSuggestionsQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.schedules.linkFactorySkills.queryOptions({
		input: { workspaceId, dryRun: true },
	});

export const workspaceWorkProjectsQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.work.listProjects.queryOptions({
		input: { workspaceId, status: "active", limit: 100 },
	});

export const workspaceWorkOfferProjectsQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.work.listOfferProjects.queryOptions({
		input: { workspaceId },
	});

export const workflowRunInspectQueryOptions = (runId: string) =>
	osQuery.skills.inspectWorkflowRun.queryOptions({ input: { runId } });

export const runSensitiveDataLatchQueryOptions = (runId: string) =>
	osQuery.skills.getRunSensitiveDataLatch.queryOptions({
		input: { runRef: { kind: "skill_run", id: runId } },
	});

export const runUsefulnessQueryOptions = (runId: string) =>
	osQuery.skills.getRunUsefulness.queryOptions({ input: { runId } });

export const workflowStepRecordsQueryOptions = (runId: string) =>
	osQuery.skills.listWorkflowSteps.queryOptions({ input: { runId } });

export const workflowRunTimelineQueryOptions = (runId: string) =>
	osQuery.skills.getWorkflowRunTimeline.queryOptions({ input: { runId } });

export const workflowRunArtifactQueryOptions = (runId: string, path: string) =>
	osQuery.skills.getRunArtifact.queryOptions({ input: { runId, path } });

/** One Home/kernel execution. Home ids are not skill-workflow run ids. */
export const homeRunQueryOptions = (runId: string) =>
	osQuery.kernelRuntime.readRun.queryOptions({ input: { runId } });

export const artifactReleaseTargetQueryOptions = (
	tediId: string,
	artifactId: string,
) =>
	osQuery.cognitiveRuntime.getArtifactReleaseReview.queryOptions({
		input: { tediId, sourceArtifactId: artifactId },
	});

/** Converged parent + delegated-branch evidence for one Home execution. */
export const homeRunTraceQueryOptions = (runId: string) =>
	osQuery.kernelRuntime.readRunTrace.queryOptions({ input: { runId } });

/** Canonical event/artifact evidence for one delegated tedi branch. */
export const homeChildRunEvidenceQueryOptions = (
	delegatedTediId: string,
	childRunId: string,
) =>
	osQuery.kernelRuntime.readChildRunEvidence.queryOptions({
		input: { delegatedTediId, childRunId, limit: 500, artifactLimit: 100 },
	});

/**
 * The newest slice of a delegated branch's events, polled by the live
 * delegation card. Smaller than the drawer's read so a running card stays
 * cheap; the drawer keeps the full evidence under its own key.
 */
export const homeChildRunActivityQueryOptions = (
	delegatedTediId: string,
	childRunId: string,
) =>
	osQuery.kernelRuntime.readChildRunEvidence.queryOptions({
		input: { delegatedTediId, childRunId, limit: 80, artifactLimit: 1 },
	});

/**
 * The caller's own connections. Two surfaces read this — the Apps page panel
 * and Workspace context in Settings — and they previously cached the identical
 * request under two hand-written keys (`os-connections`, `os-user-connections`),
 * so each mount refetched the other's data and an invalidation of one left the
 * other stale. One generated key makes them the same cache entry.
 */
export const connectionsOverviewQueryOptions = (
	input: ClientInput<typeof osApi.connections.getConnectionsOverview>,
) =>
	osQuery.connections.getConnectionsOverview.queryOptions({
		input,
		retry: false,
	});

export const mcpNetworkConfigQueryOptions = (organizationId: string) =>
	osQuery.mcpNetworkSecurity.getConfig.queryOptions({
		input: { organizationId },
		retry: false,
	});

export const installedAppConnectionsQueryOptions = (
	scope: "organization" | "personal",
) =>
	osQuery.connections.getConnectionsOverview.infiniteOptions({
		input: (offset: number) => ({
			scope,
			q: "",
			status: "all",
			limit: 100,
			offset,
		}),
		initialPageParam: 0,
		getNextPageParam: (page, _pages, offset) =>
			page.hasMore ? offset + page.rows.length : undefined,
		retry: false,
	});

export const userConnectionsQueryOptions = () =>
	osQuery.connections.getUserConnections.queryOptions({ input: {} });

/** Governed share links for one exact resource. */
/** Who has access to a workspace, and its active share links. */
export const workspaceCollaboratorsQueryOptions = (workspaceId: string) =>
	osQuery.osCollaborators.list.queryOptions({ input: { workspaceId } });

/** People in the caller's organization whose name or email contains `query`. */
export const inviteSuggestionsQueryOptions = (query: string) =>
	osQuery.osCollaborators.suggestPeople.queryOptions({ input: { query } });

/** The signed-in person's own id and name in a workspace. */
export const workspacePresenceQueryOptions = (workspaceId: string) =>
	osQuery.osCollaborators.presence.queryOptions({ input: { workspaceId } });

/** Workspaces other people shared with the caller, once opened. */
export const sharedWorkspacesQueryOptions = () =>
	osQuery.osCollaborators.listShared.queryOptions({ input: {} });

export const osSharesQueryOptions = (
	input: ClientInput<typeof osApi.osShares.shares.list>,
) => osQuery.osShares.shares.list.queryOptions({ input });

/** The signed-in reviewer's own feedback on an app's active review batch. */
export const gadgetReviewQueryOptions = (
	workspaceId: string,
	gadgetId: string,
) =>
	osQuery.osShares.reviews.getForGadget.queryOptions({
		input: { workspaceId, gadgetId },
	});

/** The people invited to one permanent link. */
export const shareInviteesQueryOptions = (shareId: string) =>
	osQuery.osShares.shares.invitees.list.queryOptions({ input: { shareId } });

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
 * The generated key PREFIX every conversation-list variant shares. Prefix
 * invalidation reaches the sidebar's archived/search/workspace variants and
 * the header's read with one namespace — the narrowest key that owns the
 * whole domain.
 */
export const homeConversationsQueryPrefix = () =>
	osQuery.kernelRuntime.listConversations.key({ type: "query" });

export const workspaceChatSearchKey = (
	organizationId?: string,
	workspaceId?: string,
	search?: string,
) =>
	[
		...homeConversationsQueryPrefix(),
		{
			organizationId,
			workspaceId,
			...(search ? { messageSearch: search } : {}),
		},
	] as const;

/** Exact cache key for an infinite Home/Workspace conversation list. */
export const homeConversationsQueryKey = (
	workspaceId?: string,
	includeArchived = false,
	search?: string,
	excludeAutomated = false,
) =>
	[
		...homeConversationsQueryPrefix(),
		{
			workspaceId: workspaceId ?? null,
			includeArchived,
			...(search ? { search } : {}),
			...(excludeAutomated ? { excludeAutomated } : {}),
		},
	] as const;

/**
 * The provider catalog behind connect affordances, read by /admin/connections
 * and the Apps page panel. One generated key so both surfaces share the fetch
 * and a connect/disconnect invalidation reaches each of them.
 */
export const connectionProvidersQueryOptions = () =>
	osQuery.connections.listProviders.queryOptions({ input: {} });

/** On-demand provider settings audit; a mutation because it calls upstream discovery. */
export const providerAuditMutationOptions = () =>
	osQuery.connections.auditProviderSettings.mutationOptions();

/** A single gadget document, the twin of `outputDetailQueryOptions`. */
export const canvasGadgetDetailQueryOptions = (
	workspaceId: string,
	gadgetId: string,
) =>
	osQuery.osWorkspaces.gadgets.get.queryOptions({
		input: { workspaceId, gadgetId },
	});

/** Whether the app's current revision has saved browser errors, and since when. */
export const appClientErrorStatusQueryOptions = (
	workspaceId: string,
	gadgetId: string,
) =>
	osQuery.osAppRuntime.clientErrorStatus.queryOptions({
		input: { workspaceId, gadgetId },
	});

/** Earlier versions of a runtime app, newest first. */
export const appRuntimeRevisionsQueryOptions = (
	workspaceId: string,
	gadgetId: string,
) =>
	osQuery.osAppRuntime.revisions.queryOptions({
		input: { workspaceId, gadgetId, limit: 20 },
	});

/**
 * What an app saved, a page of 100 records at a time in key order. A prefix
 * narrows the list to keys that start with it, literally.
 */
export const appStateRecordsQueryOptions = (
	workspaceId: string,
	gadgetId: string,
	prefix?: string,
) =>
	osQuery.osGadgetState.list.infiniteOptions({
		input: (after: string | undefined) => ({
			workspaceId,
			gadgetId,
			limit: 100,
			...(prefix ? { prefix } : {}),
			...(after ? { after } : {}),
		}),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextAfter ?? undefined,
		retry: false,
	});

/**
 * What a runtime app's server.js saved with `ctx.storage.kv`, 100 records a
 * page in key order. Only the app's builders may read it.
 */
export const appServerStorageQueryOptions = (
	workspaceId: string,
	gadgetId: string,
	prefix?: string,
) =>
	osQuery.osAppRuntime.listStorage.infiniteOptions({
		input: (after: string | undefined) => ({
			workspaceId,
			gadgetId,
			limit: 100,
			...(prefix ? { prefix } : {}),
			...(after ? { after } : {}),
		}),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextAfter ?? undefined,
		retry: false,
	});

/** The operations a runtime app declares: effect, Output slot and input. */
export const appOperationsQueryOptions = (
	workspaceId: string,
	gadgetId: string,
) =>
	osQuery.osAppRuntime.listOperations.queryOptions({
		input: { workspaceId, gadgetId },
		retry: false,
	});

/**
 * Open a workspace as the signed-in person for one app: the collaborator
 * graph recomputes the role and returns the capability the runtime consumes.
 */
export const workspaceOpenQueryOptions = (workspaceId: string, appId: string) =>
	osQuery.osCollaborators.open.queryOptions({ input: { workspaceId, appId } });

/**
 * The source files of a runtime app's current or named revision. The files
 * are downloaded once per distinct content and reused across apps, tabs and
 * visits (`app-runtime-code-store.ts`); a named revision never changes, so it
 * is never read twice in one session.
 */
export const appRuntimeCodeQueryOptions = (
	workspaceId: string,
	gadgetId: string,
	revisionId?: string,
) => ({
	...osQuery.osWorkspaces.gadgets.getCode.queryOptions({
		input: { workspaceId, gadgetId, revisionId },
		...(revisionId ? { staleTime: Number.POSITIVE_INFINITY } : {}),
		// The loader below always fills in the files.
		select: (data) =>
			data as {
				code: AppRuntimeLoadedCode | null;
				manifest?: OsGadgetManifest;
			},
	}),
	queryFn: (): Promise<{
		code: AppRuntimeCode | null;
		manifest?: OsGadgetManifest;
	}> =>
		loadAppRuntimeCode((knownFilesSha256) =>
			osApi.osWorkspaces.gadgets.getCode({
				workspaceId,
				gadgetId,
				revisionId,
				knownFilesSha256,
			}),
		),
});

export const gadgetExecutionsQueryOptions = (
	workspaceId: string,
	gadgetId: string,
	limit: number,
	options: Pick<
		ClientInput<typeof osApi.osWorkspaces.executions.list>,
		"callId" | "includeTraces" | "status"
	> = {},
) =>
	osQuery.osWorkspaces.executions.list.queryOptions({
		input: {
			workspaceId,
			gadgetId,
			limit,
			...options,
		},
	});

export const collaborationProposalsQueryOptions = (
	input: ClientInput<typeof osApi.osWorkspaces.collaboration.list>,
) => osQuery.osWorkspaces.collaboration.list.queryOptions({ input });

export const blueprintDetailQueryOptions = (blueprintId: string) =>
	osQuery.osWorkspaces.blueprints.get.queryOptions({ input: { blueprintId } });

export const blueprintRevisionsQueryOptions = (blueprintId: string) =>
	osQuery.osWorkspaces.blueprints.revisions.queryOptions({
		input: { blueprintId },
	});

export const blueprintGalleryQueryOptions = (limit: number) =>
	osQuery.osWorkspaces.blueprints.gallery.queryOptions({ input: { limit } });

/** Search every workspace page within the canonical workspace domain. */
export const commandPaletteWorkspacesQueryOptions = (limit: number) =>
	osQuery.osWorkspaces.workspaces.list.infiniteOptions({
		input: (offset: number) => ({ status: "active", limit, offset }),
		initialPageParam: 0,
		getNextPageParam: (page, _pages, offset) =>
			page.truncated ? offset + page.items.length : undefined,
	});

export const commandPaletteOutputLibraryQueryOptions = (limit: number) =>
	osQuery.osWorkspaces.outputs.library.queryOptions({
		input: { status: "active", limit },
	});

export const commandPaletteWorkspaceOutputsQueryOptions = (
	workspaceId: string,
) =>
	osQuery.osWorkspaces.outputs.list.infiniteOptions({
		input: (offset: number) => ({
			workspaceId,
			status: "active",
			limit: CANVAS_RESOURCE_LIST_LIMIT,
			offset,
		}),
		initialPageParam: 0,
		getNextPageParam: (page) => page.nextOffset ?? undefined,
	});

export const commandPaletteWorkspaceAppsQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.gadgets.list.infiniteOptions({
		input: (offset: number) => ({
			workspaceId,
			status: "active",
			limit: CANVAS_RESOURCE_LIST_LIMIT,
			offset,
		}),
		initialPageParam: 0,
		getNextPageParam: (page) => page.nextOffset ?? undefined,
	});

export const workspaceAppSearchQueryOptions = (query: string, limit: number) =>
	osQuery.osWorkspaces.gadgets.search.queryOptions({ input: { query, limit } });

/**
 * Home's run set and transcript. The realtime lane patches both entries by
 * exact key, so the reads, the focus-convergence invalidations, and the realtime
 * projections have to address the same generated key or streaming writes land
 * in a namespace nothing renders.
 */
export const HOME_MESSAGES_PAGE_LIMIT = 50;

export const homeRunSetQueryOptions = (conversationId: string) =>
	osQuery.kernelRuntime.readRunSet.queryOptions({ input: { conversationId } });

/** Delegated child runs of one Home conversation, with retry eligibility. */
export const homeChildRunTreeQueryOptions = (conversationId: string) =>
	osQuery.kernelRuntime.readChildRunTree.queryOptions({
		input: { conversationId },
	});

export const homeChildRunTreeQueryKey = (conversationId: string | null) =>
	homeChildRunTreeQueryOptions(conversationId ?? "").queryKey;

export const homeRunSteeringQueryOptions = (
	runId: string,
	organizationId?: string,
) =>
	osQuery.kernelRuntime.controlRunSteering.queryOptions({
		input: { runId, action: "inspect", organizationId },
	});

/** Settled EUR credit charges for one Home conversation's runs. */
export const homeConversationChargesQueryOptions = (conversationId: string) =>
	osQuery.kernelRuntime.readConversationCharges.queryOptions({
		input: { conversationId },
	});

/** Active event triggers that will wake a tedi in this Home conversation. */
export const homeConversationWaitsQueryOptions = (conversationId: string) =>
	osQuery.kernelRuntime.listConversationWaits.queryOptions({
		input: { conversationId },
	});

export const workspaceConversationChargesQueryOptions = (
	workspaceId: string,
	conversationId: string,
) =>
	osQuery.osWorkspaces.workspaces.conversationCharges.queryOptions({
		input: { workspaceId, conversationId },
	});

/** Change records for a time range, paged by `nextAfterSequence`. */
export const workspaceChangeRecordsInfiniteOptions = (
	workspaceId: string,
	range: { from: string; until: string },
	limit: number,
) =>
	osQuery.osWorkspaces.workspaces.changeRecords.infiniteOptions({
		input: (afterSequence: number | undefined) => ({
			workspaceId,
			...range,
			limit,
			...(afterSequence === undefined ? {} : { afterSequence }),
		}),
		initialPageParam: undefined as number | undefined,
		getNextPageParam: (page) => page.nextAfterSequence ?? undefined,
	});

export const pendingHomeDelegationsQueryOptions = (workspaceId?: string) =>
	osQuery.kernelRuntime.listPendingHomeDelegations.queryOptions({
		input: workspaceId ? { workspaceId } : {},
	});

/** Active context-only capability references for one exact Home conversation. */
export const conversationCapabilitiesQueryOptions = (conversationId: string) =>
	osQuery.kernelRuntime.listConversationCapabilities.queryOptions({
		input: { conversationId },
	});

/** Immutable, context-only artifact revision pins for one Home conversation. */
export const conversationArtifactPinsQueryOptions = (conversationId: string) =>
	osQuery.kernelRuntime.listConversationArtifactPins.queryOptions({
		input: { conversationId },
	});

/** Organization capability catalog offered by the conversation palette. */
export const activeCapabilitiesQueryOptions = () =>
	osQuery.capabilities.list.queryOptions({
		input: { status: "active", limit: 100, offset: 0 },
	});

export const homeRunSetQueryKey = (conversationId: string | null) =>
	homeRunSetQueryOptions(conversationId ?? "").queryKey;

export const homeMessagesQueryOptions = (
	conversationId: string,
	limit: number = HOME_MESSAGES_PAGE_LIMIT,
) =>
	osQuery.kernelRuntime.readMessages.queryOptions({
		input: { conversationId, limit },
	});

export const homeMessagesQueryKey = (
	conversationId: string | null,
	limit: number = HOME_MESSAGES_PAGE_LIMIT,
) => homeMessagesQueryOptions(conversationId ?? "", limit).queryKey;

export const runArtifactsQueryOptions = (runId: string) =>
	osQuery.skills.listRunArtifacts.queryOptions({ input: { runId } });

/** The engine-verified retry inbox — restartId is epoch-bound, never inferred. */
export const workflowRetryCandidatesQueryOptions = () =>
	osQuery.skills.listWorkflowRetryCandidates.queryOptions({ input: {} });

export const skillRunHistoryQueryOptions = (limit: number) =>
	osQuery.skills.runWorkflowHistory.queryOptions({ input: { limit } });

/**
 * `summary: true` keeps the catalog light, and the explicit limit/offset are
 * load-bearing: the handler defaults to 20 when the input is omitted.
 */
type PagedSearchInput = { limit: number; offset?: number; query?: string };

function normalizePagedSearch(input: number | PagedSearchInput) {
	return typeof input === "number" ? { limit: input, offset: 0 } : input;
}

export const skillCatalogQueryOptions = (
	input:
		| number
		| (PagedSearchInput &
				Pick<
					ClientInput<typeof osApi.skills.listByOrg>,
					| "excludeArchived"
					| "excludeImprovements"
					| "lifecycleState"
					| "catalogView"
				>),
) =>
	osQuery.skills.listByOrg.queryOptions({
		input: { ...normalizePagedSearch(input), summary: true },
	});

/** Org-wide pace-layer balance against the 75/20/5 healthy envelope. */
export const skillPortfolioBalanceQueryOptions = () =>
	osQuery.skills.portfolioBalance.queryOptions({ input: {} });

export const skillDetailQueryOptions = (skillId: string) =>
	osQuery.skills.get.queryOptions({ input: { id: skillId } });

export const skillRetrievalOutcomesQueryOptions = (skillId: string) =>
	osQuery.skills.getRetrievalOutcomes.queryOptions({ input: { skillId } });

export const skillMoveMutationOptions = () =>
	osQuery.skills.moveToTedi.mutationOptions();

type SkillRunsInput = ClientInput<typeof osApi.skills.runWorkflowHistory>;

/**
 * One skill's runs, newest first. A status alone, or a filter that is
 * empty, reads the same list the Overview tab and the Draft notice use.
 */
export const skillRunsQueryOptions = (
	skillId: string,
	filter?:
		| SkillRunsInput["status"]
		| Pick<
				SkillRunsInput,
				"status" | "trigger" | "skillRevision" | "startedAfter" | "offset"
		  >,
	limit = 50,
) =>
	osQuery.skills.runWorkflowHistory.queryOptions({
		input: {
			skillId,
			...(typeof filter === "string" ? { status: filter } : filter),
			limit,
		},
	});

export const skillReliabilityQueryOptions = (skillId: string) =>
	osQuery.skills.getWorkflowReliability.queryOptions({
		input: { skillId, limit: 100 },
	});

export const skillRevisionsQueryOptions = (skillId: string) =>
	osQuery.skills.listWorkflowRevisions.queryOptions({
		input: { skillId, limit: 100 },
	});

/** Improvement proposals and adoption history scoped to one skill. */
export const skillWorkflowDraftsQueryOptions = (skillId: string) =>
	osQuery.skills.listByOrg.queryOptions({
		input: { improvementsOf: skillId, limit: 100, offset: 0 },
	});

export const skillRunStatusQueryOptions = (runId: string) =>
	osQuery.skills.runWorkflowStatus.queryOptions({ input: { runId } });

export const skillRunToolCallsQueryOptions = (runId: string) =>
	osQuery.skills.listWorkflowToolCalls.queryOptions({
		input: { runId, includeContent: false, limit: 200, offset: 0 },
	});

export const skillWorkflowRevisionSourceQueryOptions = (runId: string) =>
	osQuery.skills.getWorkflowRevision.queryOptions({
		input: { runId, includeSource: true },
	});

/** The files of two versions that ran, older first, to show what changed. */
export const skillWorkflowRevisionCompareQueryOptions = (
	baselineRunId: string,
	candidateRunId: string,
) =>
	osQuery.skills.compareWorkflowRevisions.queryOptions({
		input: { baselineRunId, candidateRunId, includeSource: true },
	});

export const skillSpecificSchedulesQueryOptions = (skillId: string) =>
	osQuery.skills.listWorkflowSchedules.queryOptions({
		input: { skillId, limit: SKILL_SCHEDULES_LIMIT },
	});

export const skillSchedulesQueryOptions = (input: number | PagedSearchInput) =>
	osQuery.skills.listWorkflowSchedules.queryOptions({
		input: normalizePagedSearch(input),
	});

type WorkflowCatalogInput = PagedSearchInput &
	Pick<
		ClientInput<typeof osApi.workflows.listDefinitions>,
		"excludeImprovements"
	>;

export const workflowDefinitionsQueryOptions = (
	input: number | WorkflowCatalogInput,
) =>
	osQuery.workflows.listDefinitions.queryOptions({
		input: normalizePagedSearch(input),
	});

/**
 * Definition health is read by Skills, Triggers, and a run's detail with the
 * same limit. One generated key keeps that a single fetch and keeps Triggers'
 * post-run invalidation reaching all three.
 */
export const workflowDefinitionHealthQueryOptions = (
	input: number | WorkflowCatalogInput,
) =>
	osQuery.workflows.listDefinitionHealth.queryOptions({
		input: normalizePagedSearch(input),
	});

/**
 * Rationale reads carry no runId: the contract exposes no such filter, so a
 * run's detail lists the tedi's recent records and matches client-side. The
 * generated key therefore encodes tedi + page size only, and two runs of one
 * tedi correctly share the entry.
 */
export const RUN_RATIONALE_LIMIT = 100;

export const rationaleListQueryOptions = (
	input: ClientInput<typeof osApi.rationaleRecords.list>,
) => osQuery.rationaleRecords.list.queryOptions({ input });

export const tediRationaleQueryOptions = (tediId: string, limit: number) =>
	rationaleListQueryOptions({ tediId, limit });

/** Totals, daily cost history and recommendations for the tedi Efficiency card. */
export const tediUsageQueryOptions = (
	tediId: string,
	period: NonNullable<
		ClientInput<typeof osApi.tediUsage.getTediUsage>["period"]
	>,
) => osQuery.tediUsage.getTediUsage.queryOptions({ input: { tediId, period } });

/** Per-run USD comes from `tedi_call_costs` rows, grouped by runId client-side. */
export const tediCallCostsQueryOptions = (
	tediId: string,
	period: NonNullable<
		ClientInput<typeof osApi.tediUsage.getCallCosts>["period"]
	>,
) => osQuery.tediUsage.getCallCosts.queryOptions({ input: { tediId, period } });

/** Billing-grade cost attribution for the billing page's "Where the money went". */
export const costDrilldownQueryOptions = (
	organizationId: string,
	period: NonNullable<
		ClientInput<typeof osApi.orgUsage.getCostDrilldown>["period"]
	>,
) =>
	osQuery.orgUsage.getCostDrilldown.queryOptions({
		input: { organizationId, period },
	});

/** Newest itemised calls under "Where the money went"; kept small because large orgs' ledger reads have timed out. */
const COST_LEDGER_LIMIT = 50;
export const costLedgerQueryOptions = (
	organizationId: string,
	period: NonNullable<
		ClientInput<typeof osApi.orgUsage.getBillingLedger>["period"]
	>,
) =>
	osQuery.orgUsage.getBillingLedger.queryOptions({
		input: { organizationId, period, limit: COST_LEDGER_LIMIT },
	});

/** Canvas' compute chip and the Compute surface share one posture fetch. */
export const computePostureQueryOptions = (
	window: NonNullable<ClientInput<typeof osApi.osCompute.posture>["window"]>,
) => osQuery.osCompute.posture.queryOptions({ input: { window } });

export const pendingApprovalsQueryOptions = (workspaceId?: string) =>
	osQuery.tediApprovals.list.queryOptions({
		input: {
			status: "pending",
			decidableOnly: true,
			limit: 100,
			...(workspaceId ? { workspaceId } : {}),
		},
	});

/** Pending requests to keep a flow draft as a skill (flow.promote). */
export const skillPromotionRequestsQueryOptions = () =>
	osQuery.tediApprovals.list.queryOptions({
		input: {
			status: "pending",
			actionType: "skill_draft_promotion",
			decidableOnly: true,
			limit: 20,
		},
	});

/**
 * Read-only audit of which skills use an app's tools and which of those tools
 * lack skill coverage or an output schema. Without an app it can only list
 * skills that name no tool.
 */
export const skillToolCoverageQueryOptions = (appId?: string) =>
	osQuery.skills.auditToolCoverage.queryOptions({
		input: { limit: 500, ...(appId ? { appId } : {}) },
	});

export const skillLowQualityQueryOptions = (limit: number, offset: number) =>
	osQuery.skills.auditLowQuality.queryOptions({
		input: { lifecycleStates: ["active", "crystallized"], limit, offset },
	});

/** Active or proven tedi skills an owner or admin can promote to the org library. */
export const skillPromotionCandidatesQueryOptions = () =>
	osQuery.skills.listPromotionCandidates.queryOptions({
		input: { limit: 20 },
	});

/** Drafts and proposals a tedi recorded without changing anything yet. */
export const provisionalOutcomesQueryOptions = () =>
	osQuery.tediApprovals.listProvisionalOutcomes.queryOptions({
		input: { limit: 50 },
	});

/** Promotion requests, matched to provisional outcomes by payload id. */
export const provisionalPromotionRequestsQueryOptions = () =>
	osQuery.tediApprovals.list.queryOptions({
		input: { actionType: "provisional_outcome_promotion", limit: 100 },
	});

export const clearableExpiredApprovalsQueryOptions = () =>
	osQuery.tediApprovals.list.queryOptions({
		input: { clearableExpiredOnly: true, decidableOnly: true, limit: 100 },
	});

export const focusedApprovalQueryOptions = (id?: string) =>
	osQuery.tediApprovals.list.queryOptions({
		input: { id, decidableOnly: true, limit: 1 },
	});

/**
 * The latest approval requests in every state, for Activity history; with a
 * workspace, only the requests made in it.
 */
export const approvalHistoryQueryOptions = (workspaceId?: string) =>
	osQuery.tediApprovals.list.queryOptions({
		input: { limit: 50, ...(workspaceId ? { workspaceId } : {}) },
	});

export const approvalExecutionAttentionQueryOptions = (offset = 0) =>
	osQuery.tediApprovals.list.queryOptions({
		input: { executionAttentionOnly: true, limit: 50, offset },
	});

/** The organization's saved auto-approval rules, newest first. */
export const approvalRulesQueryOptions = () =>
	osQuery.osApprovalRules.list.queryOptions();

/** Recent tool calls across the organization, from the audit log. */
export const recentToolActivityQueryOptions = () =>
	osQuery.analytics.getRecentActivity.queryOptions({ input: { limit: 50 } });

export const workItemListQueryOptions = (
	input: ClientInput<typeof osApi.workItems.list>,
) => osQuery.workItems.list.queryOptions({ input });

// Created on first use, so tests that stub `@/lib/api` need not supply it.
let workListRead: typeof osQuery | undefined;
const workListReadQuery = () =>
	(workListRead ??= createTanstackQueryUtils(osWorkListReadApi));

export const workDashboardReadyQueryOptions = (
	scope: Pick<
		ClientInput<typeof osApi.workItems.list>,
		"projectId" | "goalId" | "epicId"
	> = {},
) =>
	workListReadQuery().workItems.list.queryOptions({
		input: {
			...scope,
			disposition: "accepted",
			readiness: "ready",
			includeCapabilityBlockers: true,
			groupReadyByProject:
				scope.projectId || scope.goalId || scope.epicId ? undefined : true,
			limit: 1,
		},
		select: ({ readinessCounts, readyByProject }) => ({
			count: readinessCounts?.ready,
			truncated: readinessCounts?.truncated,
			capabilityBlockers: readinessCounts?.capabilityBlockers,
			byProject: readyByProject,
		}),
	});

/** All work: 100 newest items per page under the same server-side filters.
 * Same cache keys as `osQuery.workItems.list`, with the longer Work list
 * timeout so a readiness first page is not cut off and retried. */
export const workItemPagesQueryOptions = (
	filters: Pick<
		ClientInput<typeof osApi.workItems.list>,
		| "disposition"
		| "excludeDisposition"
		| "openOnly"
		| "withoutWorkGroup"
		| "goalId"
		| "projectId"
		| "epicId"
		| "executor"
		| "readiness"
		| "includeReadiness"
		| "waitingFor"
		| "includeWaitingFor"
		| "titleContains"
		| "priority"
		| "accountableOwnerId"
		| "workKind"
		| "includeCost"
	>,
) =>
	workListReadQuery().workItems.list.infiniteOptions({
		input: (offset: number) => ({
			...filters,
			includeDelivery: true,
			limit: 100,
			offset,
		}),
		initialPageParam: 0,
		getNextPageParam: (page) =>
			page.pagination.hasMore
				? page.pagination.offset + page.data.length
				: undefined,
	});

/** Triage: one queue of proposals plus how much waits in every queue. */
export const workTriageQueryOptions = (projectId?: string) =>
	osQuery.workItems.listTriage.queryOptions({
		input: { ...(projectId ? { projectId } : {}), limit: 100, offset: 0 },
	});

/** Triage: accepted work kept without a project. */
export const workNeedsProjectQueryOptions = () =>
	osQuery.workItems.list.queryOptions({
		input: {
			disposition: "accepted",
			needsProject: true,
			limit: 50,
			offset: 0,
		},
	});

export const workItemDetailQueryOptions = (id: string) =>
	osQuery.workItems.getById.queryOptions({ input: { id } });

/** Direct sub-tasks of one Work Item. */
export const workItemChildrenQueryOptions = (parentWorkItemId: string) =>
	workItemListQueryOptions({ parentWorkItemId, limit: 50 });

/** The one row for this Work Item, with the tasks it is waiting for. */
export const workItemBlockersQueryOptions = (id: string) =>
	workItemListQueryOptions({
		idPrefix: id,
		includeRelationships: true,
		limit: 1,
	});

export const workItemReadinessQueryOptions = (id: string) =>
	osQuery.workItems.getReadiness.queryOptions({ input: { id } });

export const workProposalVerdictQueryOptions = (id: string) =>
	osQuery.workItems.getProposalVerdict.queryOptions({ input: { id } });

export type WorkFactoryCursor = { at: string; id: string };
export const WORK_QUEUE_LIMIT = 25;
export const WORK_ITEM_LEDGER_LIMIT = 50;

/** Readiness of up to 50 accepted Work Items, from the check runners use. */
export const workItemsReadinessQueryOptions = (workItemIds: string[]) =>
	osQuery.workItems.listReadinessProjection.queryOptions({
		input: { workItemIds, limit: 50 },
	});

export const workReadinessProjectionQueryOptions = (
	cursor?: WorkFactoryCursor,
) =>
	osQuery.workItems.listReadinessProjection.queryOptions({
		input: {
			limit: WORK_QUEUE_LIMIT,
			...(cursor ? { cursor } : {}),
		},
	});

export const workItemAttemptsQueryOptions = (
	id: string,
	cursor?: WorkFactoryCursor,
) =>
	osQuery.workItems.listAttempts.queryOptions({
		input: {
			id,
			limit: WORK_ITEM_LEDGER_LIMIT,
			...(cursor ? { cursor } : {}),
		},
	});

/**
 * The steps and messages of the newest run on a Work Item. The first read
 * loads the whole run; every later read asks only for the steps after the
 * last one in the cache and adds them (see `readWorkRunSteps`).
 */
export const workItemRunStepsQueryOptions = (
	id: string,
	attemptId?: string,
) => {
	const options = osQuery.workItems.listAttemptSteps.queryOptions({
		input: {
			id,
			limit: WORK_RUN_STEP_PAGE,
			...(attemptId ? { attemptId } : {}),
		},
	});
	return {
		...options,
		queryFn: ({ client }: { client: QueryClient }) =>
			readWorkRunSteps(
				(page) =>
					osApi.workItems.listAttemptSteps({
						id,
						limit: WORK_RUN_STEP_PAGE,
						...page,
						...(attemptId ? { attemptId } : {}),
					}),
				client.getQueryData(options.queryKey),
			),
	};
};

export const repositoryCandidateQueryOptions = (
	id: string,
	attemptId: string,
) =>
	osQuery.workItems.readRepositoryCandidate.queryOptions({
		input: { id, attemptId },
	});

export const workstationInspectionStatusQueryOptions = (
	id: string,
	attemptId: string,
) =>
	osQuery.workItems.inspectAttemptRepository.queryOptions({
		input: { id, attemptId, operation: "status" },
		retry: retryRepositoryInspection,
		retryDelay: repositoryInspectionRetryDelay,
	});

export const workstationPreviewQueryOptions = (id: string, attemptId: string) =>
	osQuery.workItems.openAttemptWorkstationPreview.queryOptions({
		input: { id, attemptId },
		retry: false,
		refetchOnWindowFocus: false,
	});

export const attemptRepositoryLogQueryOptions = (
	id: string,
	attemptId: string,
	ref?: string,
) =>
	osQuery.workItems.readAttemptRepository.queryOptions({
		input: {
			id,
			attemptId,
			operation: "log",
			...(ref ? { ref } : {}),
			limit: 25,
			offset: 0,
		},
	});

export const attemptRepositoryTreeQueryOptions = (
	id: string,
	attemptId: string,
	ref: string,
	path?: string,
) =>
	osQuery.workItems.readAttemptRepository.queryOptions({
		input: {
			id,
			attemptId,
			operation: "tree",
			ref,
			...(path ? { path } : {}),
		},
	});

export const workRepositoryReviewQueryOptions = (
	input: ClientInput<typeof osApi.workItems.reviewAttemptRepository>,
) => osQuery.workItems.reviewAttemptRepository.queryOptions({ input });

export const workItemEvidenceQueryOptions = (
	id: string,
	cursor?: WorkFactoryCursor,
) =>
	osQuery.workItems.listEvidence.queryOptions({
		input: {
			id,
			limit: WORK_ITEM_LEDGER_LIMIT,
			...(cursor ? { cursor } : {}),
		},
	});

export const workEvidencePreviewQueryOptions = (
	id: string,
	evidenceId: string,
) =>
	osQuery.workItems.previewEvidence.queryOptions({ input: { id, evidenceId } });

export const projectActiveAttemptsQueryOptions = (projectId: string) =>
	osQuery.workItems.listAttemptProjection.queryOptions({
		input: {
			projectId,
			runtimeStates: ["queued", "running", "waiting", "retrying"],
			limit: 100,
		},
		refetchInterval: 30_000,
	});

/** The routing mode a run of this Work Item uses, and where it is set. */
export const workItemRoutingModeQueryOptions = (workItemId: string) =>
	osQuery.routingMode.resolve.queryOptions({ input: { workItemId } });

export const workItemEventsQueryOptions = (id: string) =>
	osQuery.workItems.listEvents.queryOptions({ input: { id, limit: 100 } });

/** The dependency graph's scoped slice of the same list procedure. */
export const workGraphItemsQueryOptions = (
	scope: { projectId?: string },
	limit: number,
) => workItemListQueryOptions({ ...scope, limit });

export const WORKSPACE_WORK_PAGE_SIZE = 100;
export const workspaceWorkItemsQueryOptions = (
	projectId: string,
	offset = 0,
	openOrFinishedSince?: string,
) =>
	workItemListQueryOptions({
		projectId,
		offset,
		limit: WORKSPACE_WORK_PAGE_SIZE,
		includeRelationships: true,
		...(openOrFinishedSince ? { openOrFinishedSince } : {}),
	});

export const workItemRelationsQueryOptions = (
	scope: { projectId?: string },
	limit: number,
) =>
	osQuery.workItems.listRelations.queryOptions({ input: { ...scope, limit } });

/** Verification results (completed, reopened, would-block) for a window of up to 90 days. */
export const workVerificationOutcomesQueryOptions = (window: {
	since: string;
	until: string;
}) => osQuery.workItems.getVerificationOutcomes.queryOptions({ input: window });

/** Settled Attempt outcomes per task kind for a window. */
export const workAttemptOutcomesQueryOptions = (window: {
	since: string;
	until: string;
}) =>
	osQuery.workItems.getAttemptOutcomeSummary.queryOptions({
		input: { ...window, limit: 1000 },
	});

/** Latest failed or rejected Attempts, newest first, each carrying its Work item. */
export const workFailedAttemptsQueryOptions = (limit = 20) =>
	osQuery.workItems.listAttemptProjection.queryOptions({
		input: {
			outcomes: ["failed", "rejected"],
			includeLaneState: false,
			limit,
		},
	});

/** Coherence report: duplicates, idle accepted work, naming and expired runs. */
export const workGraphHealthQueryOptions = () =>
	osQuery.workItems.getWorkGraphHealth.queryOptions({ input: {} });

/** Blocked-work ranking: the blockers holding up the most downstream work. */
export const orgGraphHealthQueryOptions = (limit = 5) =>
	osQuery.workItems.getOrgGraphHealth.queryOptions({ input: { limit } });

export const WORK_CASES_LIMIT = 50;
export const WORK_APPROVALS_LIMIT = 50;
export const WORK_INTERACTIONS_LIMIT = 50;
export const WORK_CAPACITY_LIMIT = 50;

export const workCaseListQueryOptions = (
	input: ClientInput<typeof osApi.workItems.listCases> = {
		limit: WORK_CASES_LIMIT,
	},
) => osQuery.workItems.listCases.queryOptions({ input });

export const goalListQueryOptions = () =>
	osQuery.tediObjectives.list.infiniteOptions({
		input: (offset: number) => ({ limit: GOALS_PAGE_LIMIT, offset }),
		initialPageParam: 0,
		getNextPageParam: (page, _pages, offset) =>
			page.pagination.hasMore ? offset + page.data.length : undefined,
	});

export const goalCreateMutationOptions = () =>
	osQuery.tediObjectives.create.mutationOptions();

export const goalUpdateMutationOptions = () =>
	osQuery.tediObjectives.update.mutationOptions();

export const goalDeleteMutationOptions = () =>
	osQuery.tediObjectives.delete.mutationOptions();

export const goalEpicListQueryOptions = () =>
	osQuery.workItems.listCases.infiniteOptions({
		input: (cursor: { at: string; id: string } | undefined) => ({
			limit: WORK_CASES_LIMIT,
			...(cursor ? { cursor } : {}),
		}),
		initialPageParam: undefined as { at: string; id: string } | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
	});

export const workCaseDetailQueryOptions = (
	caseId: string,
	itemCursor?: string,
) =>
	osQuery.workItems.getCase.queryOptions({
		input: {
			caseId,
			itemLimit: 50,
			includeTimeline: true,
			...(itemCursor ? { itemCursor } : {}),
		},
	});

export const workApprovalsQueryOptions = (cursor?: {
	at: string;
	id: string;
}) =>
	osQuery.workApprovals.listInbox.queryOptions({
		input: { limit: WORK_APPROVALS_LIMIT, ...(cursor ? { cursor } : {}) },
	});

/** Accepted Work handed in for the viewer's approval. */
export const workItemsAwaitingMyApprovalQueryOptions = () =>
	osQuery.workItems.list.queryOptions({
		input: { awaitingApprovalBy: "me", limit: 50 },
	});

/** The open approval requests for one Work Item that the viewer decides. */
export const workItemPendingApprovalsQueryOptions = (workItemId: string) =>
	osQuery.workApprovals.listInbox.queryOptions({
		input: { workItemId, statuses: ["pending"], limit: 5 },
	});

/** Pending decisions only, so history on the inbox's first page cannot hide one. */
export const workPendingApprovalsQueryOptions = () =>
	osQuery.workApprovals.listInbox.queryOptions({
		input: { limit: 100, statuses: ["pending"] },
		// Share the no-retry policy with route prefetch; a failed prefetch must
		// not repeat when both the sidebar and the Needs you page mount.
		retry: false,
		retryOnMount: false,
	});

export type WorkInteractionListView = "inbox" | "outbox" | "audit";

export const workInteractionsQueryOptions = (
	cursor?: { at: string; id: string },
	view: WorkInteractionListView = "inbox",
	states?: Array<"open" | "resolved" | "cancelled" | "expired">,
) => {
	const input = {
		limit: WORK_INTERACTIONS_LIMIT,
		...(cursor ? { cursor } : {}),
		...(states ? { states } : {}),
	};
	if (view === "outbox")
		return osQuery.workInteractions.listOutbox.queryOptions({ input });
	if (view === "audit")
		return osQuery.workInteractions.listAudit.queryOptions({ input });
	return osQuery.workInteractions.listInbox.queryOptions({ input });
};

/** Start Decisions with a small page; the remaining requests use the returned cursor. */
export const firstDecisionPageOptions = (projectId?: string, limit = 50) =>
	osQuery.workInteractions.listInbox.queryOptions({
		input: { projectId, limit: Math.min(limit, 5), states: ["open"] },
	});

export const decisionWorkApprovalsOptions = (projectId?: string, limit = 50) =>
	osQuery.workApprovals.listInbox.queryOptions({
		input: { projectId, limit, statuses: ["pending"] },
	});

/** The open requests addressed to the caller: the Needs you list and its count. */
export const workNeedsYouInteractionsQueryOptions = () =>
	osQuery.workInteractions.listInbox.queryOptions({
		input: { limit: 100, states: ["open"] },
		refetchInterval: (query) =>
			pollingBackoff(query, 30_000, 300_000, query.state.data?.data),
	});

const inboxUrgencyMetadata = z.object({
	notification: z
		.object({ state: z.string().optional() })
		.nullish()
		.catch(null),
	attention: z.object({ kind: z.string().optional() }).nullish().catch(null),
	triage: z.object({ urgency: z.string().optional() }).nullish().catch(null),
});

/** Match the server's urgency precedence without a second inbox request. */
export const workUrgentInteractionsQueryOptions = () =>
	queryOptions({
		...workNeedsYouInteractionsQueryOptions(),
		select: (page) => ({
			...page,
			data: page.data.filter(({ request }) => {
				const metadata = inboxUrgencyMetadata.parse(request.metadata);
				return (
					metadata.notification?.state === "immediate" ||
					(metadata.attention?.kind !== "fyi" &&
						metadata.triage?.urgency === "now")
				);
			}),
		}),
	});

export const WORK_OFFICE_REFETCH_MS = 30_000;

/** Include resolved requests so answers do not disappear from today's totals. */
export const workOfficeKnocksQueryOptions = () =>
	osQuery.workInteractions.listInbox.queryOptions({
		input: { limit: 100 },
		refetchInterval: (query) =>
			pollingBackoff(query, 30_000, 300_000, query.state.data?.data),
		refetchOnWindowFocus: true,
	});

/** Reply-draft outcomes for the caller's questions since `since` (ISO). */
export const replyDraftAcceptanceQueryOptions = (since: string) =>
	osQuery.agentTurnTriage.getReplyDraftAcceptance.queryOptions({
		input: { since },
		refetchInterval: WORK_OFFICE_REFETCH_MS,
	});

/** Captured turns, drafts and lesson deliveries for the caller since `since`. */
export const captureHealthQueryOptions = (since: string) =>
	osQuery.agentTurnTriage.getCaptureHealth.queryOptions({
		input: { since },
		refetchInterval: WORK_OFFICE_REFETCH_MS,
	});

/** The caller's drafting tedis this week and today, ranked by replies that stood. */
export const replyDraftLeaderboardQueryOptions = (
	since: string,
	todaySince: string,
) =>
	osQuery.agentTurnTriage.getReplyDraftLeaderboard.queryOptions({
		input: { since, todaySince },
		refetchInterval: WORK_OFFICE_REFETCH_MS,
	});

/** The lessons the caller's sessions receive, newest first. */
export const notebookLessonsQueryOptions = () =>
	osQuery.agentTurnTriage.listLessons.queryOptions({
		input: { limit: 50 },
		refetchInterval: WORK_OFFICE_REFETCH_MS,
	});

/** Delivered vs holdout corrections for the caller's lessons over recent weeks. */
export const lessonEffectivenessQueryOptions = (weeks: number) =>
	osQuery.agentTurnTriage.getLessonEffectiveness.queryOptions({
		input: { weeks },
	});

export const workInteractionDetailQueryOptions = (
	requestId: string,
	responseCursor?: { at: string; id: string },
) =>
	osQuery.workInteractions.get.queryOptions({
		input: {
			requestId,
			responseLimit: WORK_INTERACTIONS_LIMIT,
			...(responseCursor ? { responseCursor } : {}),
		},
	});

export const dispatcherHealthQueryOptions = () =>
	osQuery.dispatcherHealth.list.queryOptions({});

/** Hourly admissions and outcomes one machine reported over the last 12 hours. */
export const runnerThroughputQueryOptions = (machineName: string) =>
	osQuery.dispatcherHealth.listRunnerThroughput.queryOptions({
		input: { machineName, hours: 12 },
	});

/** Recent attempts the Runners view joins to runner reports for titles and outcomes. */
export const workRunnerAttemptsQueryOptions = () =>
	osQuery.workItems.listAttemptProjection.queryOptions({
		input: { includeLaneState: false, limit: 100 },
	});

/** Every running Attempt, so each hosted agent session gets its own row. */
export const workRunningAttemptsQueryOptions = () =>
	osQuery.workItems.listAttemptProjection.queryOptions({
		input: { includeLaneState: false, runtimeStates: ["running"], limit: 100 },
	});

export const workMapQueryOptions = (stalledAfterHours: number) =>
	osQuery.workMap.read.queryOptions({ input: { stalledAfterHours } });

/** Polled every 10s: the board is a glance surface for live local sessions. */
export const WORK_AGENT_SESSIONS_REFETCH_MS = 10_000;

type OfficeCursor = { at: string; id: string } | undefined;

/** Pages back through the retained 24 hours with the server's cursor. */
export const officeOperationsQueryOptions = () =>
	osQuery.workAgentSessions.listOperations.infiniteOptions({
		input: (before: OfficeCursor) => ({ limit: 100, before }),
		initialPageParam: undefined as OfficeCursor,
		getNextPageParam: (page) => page.nextBefore ?? undefined,
		retry: false,
		refetchInterval: 30_000,
		refetchOnWindowFocus: true,
	});

export const attentionLayoutQueryOptions = () =>
	osQuery.workAgentSessions.getAttentionLayout.queryOptions({ input: {} });

export const workAttentionQueryOptions = (workspaceId?: string) =>
	osQuery.workAgentSessions.attention.queryOptions({
		input: { utcOffsetMinutes: new Date().getTimezoneOffset(), workspaceId },
		staleTime: 0,
	});

export const workAgentSessionsQueryOptions = (includeEnded = false) =>
	osQuery.workAgentSessions.list.queryOptions({
		input: includeEnded ? { includeEnded: true } : {},
		refetchInterval: WORK_AGENT_SESSIONS_REFETCH_MS,
		refetchOnWindowFocus: true,
	});

/** The caller's private request ledger: what they asked their local agents. */
export const agentSessionRequestsQueryOptions = () =>
	osQuery.workAgentSessions.listRequests.queryOptions({
		input: { limit: 200 },
		retry: false,
		retryOnMount: false,
		refetchInterval: WORK_AGENT_SESSIONS_REFETCH_MS,
		refetchOnWindowFocus: true,
	});

export const workProjectContributorsQueryOptions = (projectId: string) =>
	osQuery.workAgentSessions.contributors.queryOptions({
		input: { projectId },
		refetchInterval: WORK_AGENT_SESSIONS_REFETCH_MS,
		refetchOnWindowFocus: true,
	});

export const workSchedulerQueryOptions = () =>
	osQuery.workScheduler.listReady.queryOptions({
		input: { limit: 50, candidateLimit: 200 },
	});

export const workResourcePoolsQueryOptions = (
	cursor?: string,
	resourceKey?: string,
	saturatedOnly = false,
) =>
	osQuery.workItems.listResourcePools.queryOptions({
		input: {
			limit: WORK_CAPACITY_LIMIT,
			...(cursor ? { cursor } : {}),
			...(resourceKey ? { resourceKey } : {}),
			...(saturatedOnly ? { saturatedOnly: true } : {}),
		},
	});

export const workBudgetEnvelopesQueryOptions = (cursor?: string) =>
	osQuery.workItems.listBudgetEnvelopes.queryOptions({
		input: {
			limit: WORK_CAPACITY_LIMIT,
			includeDisabled: true,
			...(cursor ? { cursor } : {}),
		},
	});

export const MEMORY_ENTITY_PAGE_SIZE = 25;

export type MemoryEntityFilters = {
	entityType?: z.infer<typeof MemoryEntityTypeSchema>;
	status?: "active" | "merged" | "deprecated";
};

/** Governed memory entities, in stable id order, one cursor page at a time. */
export const memoryEntityListQueryOptions = (filters: MemoryEntityFilters) =>
	osQuery.memoryEntities.listEntities.infiniteOptions({
		input: (cursor: string | undefined) => ({
			limit: MEMORY_ENTITY_PAGE_SIZE,
			...filters,
			...(cursor ? { cursor } : {}),
		}),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
	});

/** `memoryGraph.health` declares no `.input()`. */
export const memoryHealthQueryOptions = () =>
	osQuery.memoryGraph.health.queryOptions({});

/** Bounded, capped findings over facts/edges; declares no `.input()`. */
export const memoryHealthFindingsQueryOptions = () =>
	osQuery.memoryGraph.healthFindings.queryOptions({});

export const knowledgeListQueryOptions = (limit: number) =>
	osQuery.knowledge.list.queryOptions({ input: { limit } });

export const tediKnowledgeMapQueryOptions = (
	tediId: string,
	depth: number,
	maxNodes: number,
) =>
	osQuery.memoryGraph.graph.visualization.queryOptions({
		input: { view: "knowledge_map", tediId, depth, maxNodes },
	});

/** A tedi's core memory sections and the names of its notes. */
export const tediCoreMemoryQueryOptions = (tediId: string) =>
	osQuery.tediMemory.readCore.queryOptions({ input: { tediId } });

/** Earlier core memory versions, newest first. Needs Update tedis. */
export const tediCoreMemoryVersionsQueryOptions = (
	tediId: string,
	limit: number,
) =>
	osQuery.tediMemory.listCoreVersions.queryOptions({
		input: { tediId, limit },
	});

/** Review receipts of core memory versions, newest first. Needs Update tedis. */
export const tediCoreMemoryRevisionsQueryOptions = (tediId: string) =>
	osQuery.tediMemory.listRevisions.queryOptions({ input: { tediId } });

export const tediMemoryNoteQueryOptions = (tediId: string, name: string) =>
	osQuery.tediMemory.readNote.queryOptions({ input: { tediId, name } });

export const tediMemoryNoteRevisionsQueryOptions = (
	tediId: string,
	name: string,
) => osQuery.tediMemory.listRevisions.queryOptions({ input: { tediId, name } });

/** Revision receipts of an organization fact, newest first. Other facts are NOT_FOUND. */
export const memoryFactRevisionsQueryOptions = (factId: string) =>
	osQuery.memoryGraph.listRevisions.queryOptions({ input: { factId } });

export const tediExpertiseQueryOptions = (tediId: string) =>
	osQuery.memoryGraph.expertise.queryOptions({ input: { tediId } });

export const latestGrowthSnapshotQueryOptions = (tediId: string) =>
	osQuery.growthSnapshots.latest.queryOptions({ input: { tediId } });

/** Recurring negative interactions with one tedi, grouped by issue. */
export const recurringLearningIssuesQueryOptions = (tediId: string) =>
	osQuery.learningFeedback.analyzeRecurringIssues.queryOptions({
		input: { tediId },
	});

/** Improvement proposals made from one tedi's recurring issues. */
export const learningImprovementsQueryOptions = (tediId: string) =>
	osQuery.learningFeedback.listImprovements.queryOptions({
		input: { tediId },
	});

export const activeHarnessVersionQueryOptions = (tediId: string) =>
	osQuery.harness.getActiveHarnessVersion.queryOptions({ input: { tediId } });

/** Harness versions of one tedi. Read-only: promotion is a separate write. */
export const harnessVersionsQueryOptions = (tediId: string) =>
	osQuery.harness.listHarnessVersions.queryOptions({
		input: { tediId, limit: 100 },
	});

/** Components of one harness version that differ from the tedi's active version. */
export const harnessCompareQueryOptions = (
	tediId: string,
	candidateHarnessVersionId: string,
) =>
	osQuery.harness.compareHarnessVersions.queryOptions({
		input: { tediId, candidateHarnessVersionId },
	});

/** Eval summary and promotion-gate decision of one harness version. */
export const harnessEvalSummaryQueryOptions = (
	tediId: string,
	harnessVersionId: string,
) =>
	osQuery.harness.getEvalSummaryForVersion.queryOptions({
		input: { tediId, harnessVersionId },
	});

/** Recent trace bundles one harness version produced, newest first. */
export const harnessTraceBundlesQueryOptions = (
	tediId: string,
	harnessVersionId: string,
) =>
	osQuery.harness.listTraceBundles.queryOptions({
		input: { tediId, harnessVersionId, limit: 5 },
	});

export const kernelTraceBundlesQueryOptions = (limit: number) =>
	osQuery.harness.listKernelTraceBundles.queryOptions({
		input: { limit, includeSize: true },
	});

export const kernelTraceBundleFileQueryOptions = (
	organizationId: string,
	runId: string,
	fileName: z.infer<typeof KernelTraceBundleFileNameSchema>,
) =>
	osQuery.harness.readKernelTraceBundleFile.queryOptions({
		input: { organizationId, runId, fileName },
	});

/** Per-case eval results one harness version recorded, newest first. */
export const harnessEvalResultsQueryOptions = (
	tediId: string,
	harnessVersionId: string,
) =>
	osQuery.harness.listEvalResults.queryOptions({
		input: { tediId, harnessVersionId, limit: 200 },
	});

/** Eval runs of one tedi across its harness versions. */
export const harnessEvalRunsQueryOptions = (tediId: string) =>
	osQuery.harness.listEvalRuns.queryOptions({
		input: { tediId, limit: 100 },
	});

/** Baseline and follow-up recurrence rates for one proposed change. */
export const learningFeedbackSummaryQueryOptions = (input: {
	subjectKind: LearningSubjectKind;
	subjectId: string;
	issueKey: string;
}) => osQuery.learningFeedback.getSummary.queryOptions({ input });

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
 * The billing catalog backing the subscription section. The procedure declares
 * no `.input()`, so /admin/organization and /admin/billing share one cache row.
 */
export const billingPlansQueryOptions = () =>
	osQuery.billing.listPlans.queryOptions({});

/** Entitlement, balance, period totals, and plan limits — no `.input()`. */
export const billingOverviewQueryOptions = () =>
	osQuery.billing.getOverview.queryOptions({});

/** Each UTC day's share of the monthly credit allowance, by credit kind. */
export const billingDailyUsageQueryOptions = (window: BillingUsageWindow) =>
	osQuery.billing.getDailyUsage.queryOptions({ input: { window } });

/** One-time credit packs an owner can buy; no `.input()`. */
export const billingTopUpPacksQueryOptions = () =>
	osQuery.billing.listTopUpPacks.queryOptions({});

export const portableWebMcpConfigurationsQueryOptions = () =>
	osQuery.tedis.listPortableWebMcpConfigurations.queryOptions({});

/**
 * The MCP payment ledger backing /admin/payments. The complete validated
 * input — filters included — is the cache identity, so the route loader and
 * the surface must build it through the same `admin-payments-search.ts`
 * input builders.
 */
export const mcpPaymentsEventsQueryOptions = (
	input: ClientInput<typeof osApi.mcpPayments.listEvents>,
) => osQuery.mcpPayments.listEvents.queryOptions({ input });

export const mcpPaymentsSpendSummaryQueryOptions = (
	input: ClientInput<typeof osApi.mcpPayments.spendSummary>,
) => osQuery.mcpPayments.spendSummary.queryOptions({ input });

export const mcpPaymentsPoliciesQueryOptions = (
	input: ClientInput<typeof osApi.mcpPayments.listPolicies>,
) => osQuery.mcpPayments.listPolicies.queryOptions({ input });

export const mcpPaymentsAccountsQueryOptions = () =>
	osQuery.mcpPayments.listAccounts.queryOptions({ input: {} });

export const mcpPaymentsReservationsQueryOptions = () =>
	osQuery.mcpPayments.listReservations.queryOptions({ input: {} });

export const mcpPaymentsRegisterAccountMutationOptions = () =>
	osQuery.mcpPayments.registerAccount.mutationOptions();

export const mcpPaymentsReceiptQueryOptions = (id: string) =>
	osQuery.mcpPayments.getReceipt.queryOptions({ input: { id } });

/** Both writers settle in `osQueryKeys.mcpPaymentsPolicies()`. */
export const mcpPaymentsSetBudgetPolicyMutationOptions = (
	verificationBudget = false,
) => {
	const options = osQuery.mcpPayments.setBudgetPolicy.mutationOptions();
	if (!verificationBudget) return options;
	return {
		...options,
		mutationFn: ({
			maxAmount,
			windowSeconds,
			mode,
		}: ClientInput<typeof osApi.mcpPayments.setBudgetPolicy>) =>
			osApi.mcpPayments.setVerificationBudget({
				maxAmount,
				windowSeconds,
				mode,
			}),
	};
};

export const mcpPaymentsDisablePolicyMutationOptions = (
	verificationBudget = false,
) =>
	(verificationBudget
		? osQuery.mcpPayments.disableVerificationBudget
		: osQuery.mcpPayments.disablePolicy
	).mutationOptions();

/** The most specific active budget for one app, tool and optional agent. */
export const mcpPaymentsEffectivePolicyQueryOptions = (
	input: ClientInput<typeof osApi.mcpPayments.getEffectivePolicy>,
) => osQuery.mcpPayments.getEffectivePolicy.queryOptions({ input });

export const mcpPaymentsRequestBudgetOverrideMutationOptions = () =>
	osQuery.mcpPayments.requestBudgetOverride.mutationOptions();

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
	osQuery.tediEmail.listInbox.queryOptions({
		input: { tediId, status, limit: TEDI_EMAIL_INBOX_LIMIT },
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

export const projectListQueryOptions = (
	limit: number,
	options: { offset?: number; search?: string } = {},
) => osQuery.projects.list.queryOptions({ input: { limit, ...options } });

export const projectRollupQueryOptions = (id: string) =>
	osQuery.projects.getRollup.queryOptions({ input: { id } });

/** The whole Portfolio home in one read; a tab switch never refetches it. */
export const projectPortfolioQueryOptions = () =>
	osQuery.projects.getPortfolio.queryOptions({
		input: {},
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	});

/** Each factory's last 7 days, read once per Portfolio visit. */
export const factoryScoreboardQueryOptions = () =>
	osQuery.projects.getFactoryScoreboard.queryOptions({
		input: {},
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	});

/** A project's recorded health judgments, newest first. */
export const projectHealthJudgmentsQueryOptions = (id: string) =>
	osQuery.projects.listHealthJudgments.queryOptions({
		input: { id, limit: 20 },
	});

/** Every factory's verdict; callers keep the ones in their project. */
export const factoryHealthQueryOptions = () =>
	osQuery.projects.inspectFactoryHealth.queryOptions({
		input: {},
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	});

export const projectDetailQueryOptions = (id: string) =>
	osQuery.projects.get.queryOptions({ input: { id } });

/**
 * Audit search. The unfiltered page also sources the facet list, so its key
 * must stay distinct from a narrowed one — encoding the input guarantees it.
 */
export const auditSearchQueryOptions = (
	input: ClientInput<typeof osApi.audit.search>,
) => osQuery.audit.search.queryOptions({ input });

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

export const appListQueryOptions = (limit: number) =>
	osQuery.apps.list.queryOptions({ input: { limit } });

export const installedAppsQueryOptions = () =>
	osQuery.apps.list.infiniteOptions({
		input: (offset: number) => ({ limit: 100, offset }),
		initialPageParam: 0,
		getNextPageParam: ({ pagination }) =>
			pagination.hasMore ? pagination.offset + pagination.limit : undefined,
	});

export const tediAppAssignmentsQueryOptions = (tediId: string) =>
	osQuery.tediAppAssignments.listByTedi.queryOptions({ input: { tediId } });

// ---------------------------------------------------------------------------
// App Store (/apps/store)
// ---------------------------------------------------------------------------

export const catalogListQueryOptions = (input: ListCatalogAppsInput) =>
	osQuery.catalog.list.queryOptions({ input });

export const catalogCategoriesQueryOptions = () =>
	osQuery.catalog.getCategories.queryOptions({ input: {} });

export const catalogStatsQueryOptions = () =>
	osQuery.catalog.getStats.queryOptions({ input: {} });

export const catalogHealthSummaryQueryOptions = () =>
	osQuery.catalog.getHealthSummary.queryOptions({ input: {} });

export const catalogRecentChangesQueryOptions = () =>
	osQuery.catalog.getRecentChanges.queryOptions({ input: { limit: 20 } });

export const catalogSyncLogsQueryOptions = () =>
	osQuery.catalog.getSyncLogs.queryOptions({ input: { limit: 10 } });

export const catalogAppDetailQueryOptions = (slug: string) =>
	osQuery.catalog.getBySlug.queryOptions({ input: { slug } });

export const catalogToolTestsQueryOptions = (catalogAppId: string) =>
	osQuery.catalog.getToolTests.queryOptions({
		input: { catalogAppId, limit: 20, offset: 0 },
	});

export const catalogToolTestStatsQueryOptions = () =>
	osQuery.catalog.getToolTestStats.queryOptions({ input: {} });

export const catalogDriftReportsQueryOptions = (catalogAppId: string) =>
	osQuery.catalog.getDriftReports.queryOptions({ input: { catalogAppId } });

export const catalogAppChangelogQueryOptions = (catalogAppId: string) =>
	osQuery.catalog.getAppChangelog.queryOptions({
		input: { id: catalogAppId, limit: 10 },
	});

/**
 * The app detail read shared by the /apps/$appId layout loader, the Overview
 * tab (widget previews), Content (sync interval on metadata), and Settings
 * (details form, MCP config). One `getByIdWithTools` entry is the app-record
 * source of truth on this surface — `apps.get` is deliberately NOT read here,
 * so an `apps.update` invalidation of the apps domain reaches every reader.
 */
export const appDetailQueryOptions = (appId: string) =>
	osQuery.apps.getByIdWithTools.queryOptions({ input: { appId } });

export const appEffectiveConfigQueryOptions = (appId: string) =>
	osQuery.controlPlane.getEffectiveAppConfig.queryOptions({
		input: { appId },
	});

export const appConfigVersionsQueryOptions = (appId: string) =>
	osQuery.apps.listConfigVersions.queryOptions({ input: { appId } });

// ---------------------------------------------------------------------------
// App management (/apps/$appId sub-routes)
// ---------------------------------------------------------------------------

/**
 * List limits that are part of the generated key's INPUT — the route loader
 * and the mounted surface must pass the identical number or they warm and read
 * two different cache entries.
 */
/** Rows per server-owned page in the tools collection. */
export const APP_TOOLS_PAGE_SIZE = 25;
export const APP_ANALYTICS_TOOL_LIMIT = 50;
export const APP_RECENT_EXECUTIONS_LIMIT = 20;
export const APP_RECENT_ACTIVITY_LIMIT = 50;
export const APP_ACTIVITY_REVIEW_LIMIT = 250;
export const APP_TOOL_CALL_PAYLOADS_LIMIT = 5;

export interface AppAnalyticsRange {
	from: string;
	to: string;
}

/**
 * The analytics window (last 30 days), snapped to the minute. The from/to
 * timestamps are part of every analytics generated key, so the loader and the
 * mounted surface — which call this independently — must compute the identical
 * strings within the same minute to share cache entries.
 */
export function appAnalyticsRange(now: Date = new Date()): AppAnalyticsRange {
	const end = new Date(now);
	end.setSeconds(0, 0);
	const start = new Date(end);
	start.setDate(end.getDate() - 30);
	return { from: start.toISOString(), to: end.toISOString() };
}

export const widgetLifecycleHealthQueryOptions = (
	range: AppAnalyticsRange & { installationId?: string },
) => osQuery.analytics.getWidgetLifecycleHealth.queryOptions({ input: range });

export const appToolsListQueryOptions = (
	appId: string,
	options: { page?: number; query?: string } = {},
) =>
	osQuery.appTools.list.queryOptions({
		input: {
			appId,
			limit: APP_TOOLS_PAGE_SIZE,
			offset: Math.max(0, (options.page ?? 1) - 1) * APP_TOOLS_PAGE_SIZE,
			...(options.query ? { query: options.query } : {}),
		},
	});

export const appAdaptersListQueryOptions = (appId: string) =>
	osQuery.appAdapters.list.queryOptions({ input: { appId } });

export const contentSourcesQueryOptions = (appId: string) =>
	osQuery.content.listSources.queryOptions({ input: { appId } });

export const appSecretsListQueryOptions = (appId: string) =>
	osQuery.appSecrets.list.queryOptions({ input: { appId } });

export const mcpServerStatusQueryOptions = (appId: string) =>
	osQuery.mcpServer.getStatus.queryOptions({ input: { appId } });

export const tediAppAssignmentsByAppQueryOptions = (appId: string) =>
	osQuery.tediAppAssignments.listByApp.queryOptions({ input: { appId } });

/** Session metrics with period-over-period deltas (Analytics Engine). */
export const appMetricsQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) => osQuery.analytics.getMetrics.queryOptions({ input: { appId, ...range } });

export const appAnalyticsSummaryQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) =>
	osQuery.analytics.getAppSummary.queryOptions({ input: { appId, ...range } });

export const appToolBreakdownQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) =>
	osQuery.analytics.getAppToolBreakdown.queryOptions({
		input: { appId, ...range, limit: APP_ANALYTICS_TOOL_LIMIT },
	});

export const appTimeSeriesQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) =>
	osQuery.analytics.getAppTimeSeries.queryOptions({
		input: { appId, ...range, granularity: "day" },
	});

export const appRecentExecutionsQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) =>
	osQuery.analytics.getRecentExecutions.queryOptions({
		input: { appId, ...range, limit: APP_RECENT_EXECUTIONS_LIMIT },
	});

export const appFreshnessQueryOptions = (appId: string) =>
	osQuery.analytics.getAppFreshness.queryOptions({ input: { appId } });

export const appRecentActivityQueryOptions = (appId: string) =>
	osQuery.analytics.getRecentActivity.queryOptions({
		input: { appId, limit: APP_RECENT_ACTIVITY_LIMIT },
	});

export const appHumanActivityReviewQueryOptions = (appId: string) =>
	osQuery.analytics.getHumanActivityReview.queryOptions({
		input: { appId, limit: APP_ACTIVITY_REVIEW_LIMIT },
	});

export const appCodemodeSummaryQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) =>
	osQuery.analytics.getCodemodeAnalyticsSummary.queryOptions({
		input: { appId, ...range, limit: APP_ANALYTICS_TOOL_LIMIT },
	});

export const executionDrilldownQueryOptions = (executionId: string) =>
	osQuery.analytics.getExecutionDrilldown.queryOptions({
		input: { executionId },
	});

export const traceActivityQueryOptions = (traceId: string) =>
	osQuery.analytics.getTraceActivity.queryOptions({ input: { traceId } });

export const toolCallPayloadsQueryOptions = (
	executionId: string,
	toolName: string,
) =>
	osQuery.analytics.getToolCallPayloads.queryOptions({
		input: { executionId, toolName, limit: APP_TOOL_CALL_PAYLOADS_LIMIT },
	});

/** `appGating.installedEligibility` declares no `.input()`. */
export const installedAppEligibilityQueryOptions = () =>
	osQuery.appGating.installedEligibility.queryOptions({});

export const tediRuntimeToolsQueryOptions = (tediId: string) =>
	osQuery.appGating.runtimeTools.queryOptions({ input: { tediId } });

export const sitesQueryOptions = () =>
	osQuery.sites.list.queryOptions({ input: {} });

export const siteRecoveryManifestQueryOptions = (siteId: string) =>
	osQuery.sites.getRecoveryManifest.queryOptions({ input: { siteId } });

export const siteDeprovisionPlanQueryOptions = (siteId: string) =>
	osQuery.sites.getDeprovisionPlan.queryOptions({ input: { siteId } });

export const siteDeprovisionStatusQueryOptions = (siteId: string) =>
	osQuery.sites.getDeprovisionStatus.queryOptions({ input: { siteId } });

export const docsSiteWorkspaceQueryOptions = (siteId: string) =>
	osQuery.docs.getWorkspace.queryOptions({ input: { siteId } });

export const docsChangeDiffQueryOptions = (changeId: string) =>
	osQuery.docs.getDiff.queryOptions({ input: { changeId } });

export const sitesReconciliationQueryOptions = () =>
	osQuery.sites.getReconciliation.queryOptions({ input: {} });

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

/** Partial generated keys for invalidating every input variant under a domain. */
export const osQueryKeys = {
	/** Every page of the key list; expiring-key reads live under their own key. */
	apiKeys: () => osQuery.organizations.listApiKeys.key({ type: "query" }),
	/**
	 * The whole apps domain: the list, the eligibility-free detail read, and
	 * `getByIdWithTools`. An `apps.update` (details form, sync interval, MCP
	 * config, logo bind) or `apps.delete` invalidates here so every app-record
	 * reader converges.
	 */
	apps: () => osQuery.apps.key({ type: "query" }),
	/** The Work app list and each sidebar page's app. */
	workApps: () => osQuery.osWorkspaces.gadgets.workApps.key({ type: "query" }),
	appAdapters: () => osQuery.appAdapters.key(),
	appContentSources: () => osQuery.content.listSources.key({ type: "query" }),
	appSecrets: () => osQuery.appSecrets.key({ type: "query" }),
	appTediAssignments: () => osQuery.tediAppAssignments.key({ type: "query" }),
	appTools: () => osQuery.appTools.key({ type: "query" }),
	approvalRules: () => osQuery.osApprovalRules.key({ type: "query" }),
	/** The canonical read changed by subscription and capacity checkouts. */
	billingOverview: () => osQuery.billing.getOverview.key({ type: "query" }),
	expiringApiKeys: () =>
		osQuery.organizations.getExpiringKeys.key({ type: "query" }),
	approvals: () => osQuery.tediApprovals.key({ type: "query" }),
	blueprints: () => osQuery.osWorkspaces.blueprints.key({ type: "query" }),
	/**
	 * The whole connections domain — the caller's connections AND the provider
	 * catalog, whose `referencedByOrg`/connected state a connect, disconnect, or
	 * stored key can change. Written by the OAuth popup listener and both write
	 * mutations in `connections-actions.ts`.
	 */
	connections: () => osQuery.connections.key({ type: "query" }),
	/** A tedi's delegation profile and its permission list; an owner toggle changes both. */
	earnedDelegation: () => osQuery.earnedDelegation.key({ type: "query" }),
	/** The Goals list and each goal read; projects show their goal's title. */
	goals: () => osQuery.tediObjectives.key(),
	/** Per-resource audit trails, such as a tedi's recent changes. */
	auditByResource: () => osQuery.audit.getByResource.key({ type: "query" }),
	/** Policy pack revisions and diffs; a restore publishes a new revision. */
	controlPlane: () => osQuery.controlPlane.key({ type: "query" }),
	/** Catalog list/detail/summary projections; installs can change installability. */
	catalog: () => osQuery.catalog.key({ type: "query" }),
	/**
	 * The org's own detail read plus every list projection that renders its
	 * name/slug/logo. Invalidating only `organizations.listMine` after a
	 * profile edit would leave the detail read — on the very page that edited
	 * it — stale; a profile mutation must invalidate all four.
	 */
	organizationDetail: () => osQuery.organizations.get.key({ type: "query" }),
	organizationFeatures: () =>
		osQuery.organizations.getFeatures.key({ type: "query" }),
	organizationInboundClients: () =>
		osQuery.organizations.listInboundClientInventory.key({ type: "query" }),
	organizationSignIns: () =>
		osQuery.organizations.listOrganizationMcpSignIns.key({ type: "query" }),
	organizationSsoStatus: () =>
		osQuery.organizations.getSsoStatus.key({ type: "query" }),
	organizationsOsMine: () =>
		osQuery.organizations.listOsMine.key({ type: "query" }),
	organizationsAllMine: () =>
		osQuery.organizations.listAllMine.key({ type: "query" }),
	personalAgentEnrollments: () =>
		osQuery.personalAgentInbound.list.key({ type: "query" }),
	/** Every project read: detail, list, rollup and the Projects view. */
	projects: () => osQuery.projects.key({ type: "query" }),
	/** Every policy list read on /admin/payments, whatever its filters. */
	mcpPaymentsPolicies: () =>
		osQuery.mcpPayments.listPolicies.key({ type: "query" }),
	/** Active charter, revision history, and deterministic Owner brief. */
	organizationPurpose: () => osQuery.organizationPurpose.key({ type: "query" }),
	/** Org name/slug also render from the credential-resolved context. */
	operationalContext: () =>
		osQuery.userSettings.getContext.key({ type: "query" }),
	/** Every collaboration proposal list, whatever its filters. */
	collaborationProposals: () =>
		osQuery.osWorkspaces.collaboration.list.key({ type: "query" }),
	gadgets: () => osQuery.osWorkspaces.gadgets.key({ type: "query" }),
	homeMessages: () => osQuery.kernelRuntime.readMessages.key({ type: "query" }),
	homeRunSet: () => osQuery.kernelRuntime.readRunSet.key({ type: "query" }),
	members: () => osQuery.members.listMembers.key({ type: "query" }),
	member: () => osQuery.members.getMember.key({ type: "query" }),
	modelCatalog: () => osQuery.modelCatalog.key({ type: "query" }),
	outputs: () => osQuery.osWorkspaces.outputs.key({ type: "query" }),
	/** Connected sources: an uploaded file leaves them when its Output is archived. */
	resources: () => osQuery.osWorkspaces.resources.key({ type: "query" }),
	/** Roster, detail, status, channel pairing, and operations projections. */
	tedis: () => osQuery.tedis.key({ type: "query" }),
	tediSecrets: () => osQuery.tediSecrets.key({ type: "query" }),
	/** Addresses, inbox pages, and thread reads for a tedi mailbox. */
	tediEmail: () => osQuery.tediEmail.key({ type: "query" }),
	tediAppAssignments: () => osQuery.tediAppAssignments.key({ type: "query" }),
	skillRunRetryCandidates: () =>
		osQuery.skills.listWorkflowRetryCandidates.key({ type: "query" }),
	skillRuns: () => osQuery.skills.runWorkflowHistory.key({ type: "query" }),
	runSensitiveDataLatch: () =>
		osQuery.skills.getRunSensitiveDataLatch.key({ type: "query" }),
	skills: () => osQuery.skills.key({ type: "query" }),
	skillSchedules: () =>
		osQuery.skills.listWorkflowSchedules.key({ type: "query" }),
	workflowDefinitionHealth: () =>
		osQuery.workflows.listDefinitionHealth.key({ type: "query" }),
	workspacePreferences: () =>
		osQuery.osWorkspaces.workspacePreferences.key({ type: "query" }),
	workApprovals: () => osQuery.workApprovals.listInbox.key({ type: "query" }),
	workBudgetEnvelopes: () =>
		osQuery.workItems.listBudgetEnvelopes.key({ type: "query" }),
	workCases: () => osQuery.workItems.listCases.key({ type: "query" }),
	/** Both graph-health reads; the steward run changes what each reports. */
	workGraphHealth: () =>
		osQuery.workItems.getWorkGraphHealth.key({ type: "query" }),
	orgGraphHealth: () =>
		osQuery.workItems.getOrgGraphHealth.key({ type: "query" }),
	workInteractions: () =>
		osQuery.workInteractions.listInbox.key({ type: "query" }),
	agentSessionRequests: () =>
		osQuery.workAgentSessions.listRequests.key({ type: "query" }),
	workResourcePools: () =>
		osQuery.workItems.listResourcePools.key({ type: "query" }),
	workspaces: () => osQuery.osWorkspaces.workspaces.key({ type: "query" }),
	/** Collaborators, share links and the caller's shared-workspace list. */
	collaborators: () => osQuery.osCollaborators.key({ type: "query" }),
} as const;

export const appGatewayMembershipQueryOptions = (appId: string) =>
	osQuery.apps.getGatewayMembership.queryOptions({ input: { appId } });

export const appGatewayMembershipsQueryOptions = () =>
	osQuery.apps.listGatewayMemberships.queryOptions({});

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
