import type {
	OsWorkspaceProjectRow,
	OsWorkspaceSummaryRow,
} from "../../schema/os-workspaces";

/** Workspace activity rollup for admin and usage views. */
export interface OsWorkspaceUsageSummary {
	conversationCount: number;
	messageCount: number;
	runCount: number;
}

/** Workspace run-status rollup for admin and search listings. */
export interface OsWorkspaceRunStatusSummary {
	activeRunCount: number;
	latestRun: {
		id: string;
		status: string;
		updatedAt: string;
	} | null;
}

/** One Work project link as the Work board needs it (active rows only). */
export type OsWorkspaceWorkLink = Pick<
	OsWorkspaceProjectRow,
	| "id"
	| "organizationId"
	| "workspaceId"
	| "projectId"
	| "status"
	| "createdByKind"
	| "createdById"
	| "createdAt"
	| "updatedAt"
	| "removedAt"
>;

export interface OsWorkspaceSummaryPayload {
	usage: OsWorkspaceUsageSummary;
	runStatus: OsWorkspaceRunStatusSummary;
	workLinks: OsWorkspaceWorkLink[];
}

export interface OsWorkspaceSummaryScopeParams {
	organizationId: string;
	workspaceId: string;
}

export function parseOsWorkspaceSummaryPayload(
	row: OsWorkspaceSummaryRow,
): OsWorkspaceSummaryPayload {
	const fallback: OsWorkspaceSummaryPayload = {
		usage: { conversationCount: 0, messageCount: 0, runCount: 0 },
		runStatus: { activeRunCount: 0, latestRun: null },
		workLinks: [],
	};
	try {
		return {
			usage: JSON.parse(row.usage) as OsWorkspaceUsageSummary,
			runStatus: JSON.parse(row.runStatus) as OsWorkspaceRunStatusSummary,
			workLinks: JSON.parse(row.workLinks) as OsWorkspaceWorkLink[],
		};
	} catch {
		// A payload that cannot parse is worse than an empty rollup: report the
		// row as empty rather than failing the cross-workspace read on it.
		return fallback;
	}
}
