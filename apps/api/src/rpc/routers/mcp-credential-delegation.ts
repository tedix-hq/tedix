import { resolveTediScopes } from "@tedix/mcp-shared/auth/scopes";

/**
 * Preserve the live tedi profile's authority. Delegated Work stays read-only
 * unless the tedi's tool policy, which only a person can set, allows writes.
 */
export function delegatedMcpScopes(
	profile: string | null | undefined,
	toolPolicy?: { delegatedWork?: "read" | "write" } | null,
): string[] {
	const workWrite = toolPolicy?.delegatedWork === "write";
	return resolveTediScopes(profile).filter(
		(scope) =>
			workWrite || !scope.startsWith("mcp:work.") || scope === "mcp:work.read",
	);
}

/** The caller's tuple is a lookup key, never the authority to mint a token. */
export function matchesPersistedHomeDelegation(
	row: {
		status: string;
		delegatedTediId: string | null;
		childRunId: string | null;
		metadata: Record<string, unknown> | null;
	},
	input: { tediId: string; runId: string; workItemId: string },
): boolean {
	if (!["queued", "running", "waiting"].includes(row.status)) return false;
	if (
		row.delegatedTediId === input.tediId &&
		row.childRunId === input.runId &&
		row.metadata?.workItemId === input.workItemId
	)
		return true;
	const plan = row.metadata?.homePlan;
	if (!plan || typeof plan !== "object" || Array.isArray(plan)) return false;
	const assignments = (plan as Record<string, unknown>).assignments;
	return (
		Array.isArray(assignments) &&
		assignments.some((value) => {
			if (!value || typeof value !== "object" || Array.isArray(value))
				return false;
			const assignment = value as Record<string, unknown>;
			return (
				assignment.ownerTediId === input.tediId &&
				assignment.childRunId === input.runId &&
				assignment.workItemId === input.workItemId &&
				(assignment.status === "queued" || assignment.status === "running") &&
				typeof assignment.dispatchedAt === "string" &&
				assignment.dispatchedAt.length > 0
			);
		})
	);
}
