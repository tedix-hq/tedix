import { osQuery } from "@/lib/os-query-options";

export const pendingApprovalsQueryOptions = (workspaceId?: string) =>
	osQuery.tediApprovals.list.queryOptions({
		input: {
			status: "pending",
			decidableOnly: true,
			limit: 100,
			...(workspaceId ? { workspaceId } : {}),
		},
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
export const approvalHistoryQueryOptions = (
	workspaceId?: string,
	manualHistoryOnly = false,
) =>
	osQuery.tediApprovals.list.queryOptions({
		input: {
			limit: 50,
			...(manualHistoryOnly ? { manualHistoryOnly: true } : {}),
			...(workspaceId ? { workspaceId } : {}),
		},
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
