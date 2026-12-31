import { LIVE_QUERY_META } from "@/lib/live-meta";
import type { SearchCreation } from "@tedix/api-contract/schemas/search-creation";
import { osQuery } from "@/lib/os-query-options";

/** One Home/kernel execution. Home ids are not skill-workflow run ids. */
export const homeRunQueryOptions = (runId: string) =>
	osQuery.kernelRuntime.readRun.queryOptions({
		input: { runId },
		meta: LIVE_QUERY_META,
	});

export const artifactReleaseTargetQueryOptions = (
	tediId: string,
	artifactId: string,
) =>
	osQuery.cognitiveRuntime.getArtifactReleaseReview.queryOptions({
		input: { tediId, sourceArtifactId: artifactId },
	});

/** Converged parent + delegated-branch evidence for one Home execution. */
export const homeRunTraceQueryOptions = (runId: string) =>
	osQuery.kernelRuntime.readRunTrace.queryOptions({
		input: { runId },
		meta: LIVE_QUERY_META,
	});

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
 * The generated key PREFIX every conversation-list variant shares. Prefix
 * invalidation reaches the sidebar's archived/search/workspace variants and
 * the header's read with one namespace — the narrowest key that owns the
 * whole domain.
 */
export const homeConversationsQueryPrefix = () =>
	osQuery.kernelRuntime.listConversations.key({ type: "query" });

export const sideChatsQueryKey = (
	workspaceId: string | undefined,
	sideChatParentId: string | null,
) =>
	[
		...homeConversationsQueryPrefix(),
		{ workspaceId, sideChatParentId },
	] as const;

/** Which parents of listed side chats still exist. */
export const sideChatParentsQueryKey = (workspaceId: string, ids: string[]) =>
	[...homeConversationsQueryPrefix(), { workspaceId, parents: ids }] as const;

/** The side chats a delete dialog is about to take with their parent. */
export const sideChatsToDeleteQueryKey = (
	workspaceId: string | undefined,
	parentIds: readonly string[],
) =>
	[
		...homeConversationsQueryPrefix(),
		{ workspaceId, deletingParentIds: parentIds },
	] as const;

export const workspaceChatSearchKey = (
	organizationId?: string,
	workspaceId?: string,
	search?: string,
	creation?: SearchCreation,
) =>
	[
		...homeConversationsQueryPrefix(),
		{
			organizationId,
			workspaceId,
			...(search ? { messageSearch: search } : {}),
			...(creation ? { creation } : {}),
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
