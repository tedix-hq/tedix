/** Where one organization's copies of graph facts are kept in R2_BUCKET. */
export const graphFactCopyPrefix = (organizationId: string) =>
	`account-recovery/v1/2026-11-06/graph-facts/${encodeURIComponent(organizationId)}/`;
