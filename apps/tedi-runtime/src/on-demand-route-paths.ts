// The Worker compares every request with these paths. The handlers behind them
// load large parts of the runtime, so they are imported when a path matches.
/** Fleet-scoped: a paused or retired agent has no host that resolves. */
export const WITHHOLD_BILLING_PATH = "/__internal/withhold-billing-figures";

/** Fleet-scoped: a paused or retired agent has no host that resolves. */
export const BILLING_READ_COUNTS_PATH = "/__internal/billing-read-counts";

export const WORKSPACE_APP_CALL_PATH = "/__internal/workspace-app/call";
export const WORKSPACE_APP_REVOKE_PATH = "/__internal/workspace-app/revoke";
export const WORKSPACE_APP_STORAGE_PATH = "/__internal/workspace-app/storage";
export const WORKSPACE_APP_CLOSE_DRAFT_PATH =
	"/__internal/workspace-app/close-draft";
export const WORKSPACE_APP_VALIDATE_PATH = "/__internal/workspace-app/validate";
