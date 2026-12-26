import type { DbQueryClient } from "@tedix/db/query-client";
import { REQUEST_FILING_POLICY } from "@tedix/api-contract/schemas/request-filing-policy";
import type { AgentSessionRequestOwner } from "@tedix/db/queries/agent-session-requests";
import {
	buildEmptyAutoCreatedProjectsStatement,
	buildEmptyAutoCreatedWorkspacesStatement,
} from "@tedix/db/queries/request-filings/cleanup";
import {
	buildRequestFilingsStatement,
	buildFilingDigestStatement,
} from "@tedix/db/queries/request-filings/events";
import { buildUnfiledRequestCountStatement } from "@tedix/db/queries/request-filings/unfiled";
import { buildRequestFilingSettingsStatement } from "./request-filing-settings";

export async function readFilingReview(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
	now: string,
	{ workspaceScoped = false }: { workspaceScoped?: boolean } = {},
) {
	const since = new Date(Date.parse(now) - 7 * 86_400_000).toISOString();
	const review = [
		buildRequestFilingsStatement(db, owner),
		buildEmptyAutoCreatedProjectsStatement(db, owner.organizationId, now),
		buildFilingDigestStatement(db, owner, now, since),
		buildEmptyAutoCreatedWorkspacesStatement(db, owner, now),
		buildRequestFilingSettingsStatement(db, owner),
	] as const;
	const [history, emptyProjects, [digest], emptyWorkspaces, [settings], count] =
		await (workspaceScoped
			? db.batch(review)
			: db.batch([...review, buildUnfiledRequestCountStatement(db, owner)]));
	const total = digest?.total ?? 0;
	const corrected = digest?.corrected ?? 0;
	const latest = new Map<string, (typeof history)[number]>();
	for (const event of history)
		if (event.targetId && !latest.has(event.targetId))
			latest.set(event.targetId, event);
	const filings = [...latest].map(([id, event]) => {
		const m = event.metadata;
		const confidence = typeof m?.confidence === "number" ? m.confidence : null;
		const by =
			m?.by === "correction" ? ("correction" as const) : ("auto" as const);
		return {
			id,
			text: String(m?.text ?? ""),
			projectId: typeof m?.projectId === "string" ? m.projectId : null,
			suggestedProjectId:
				typeof m?.suggestedProjectId === "string" ? m.suggestedProjectId : null,
			previousProjectId:
				typeof m?.previousProjectId === "string" ? m.previousProjectId : null,
			by,
			confidence,
			reason: String(m?.reason ?? ""),
			at: event.occurredAt,
			review:
				by === "auto" &&
				(confidence === null ||
					confidence < REQUEST_FILING_POLICY.autoApplyConfidence),
		};
	});
	return {
		automaticFilingEnabled: settings?.value.enabled === true,
		pendingFilingCount: count?.[0]?.total ?? 0,
		filings,
		emptyAutoCreated: [
			...emptyProjects.map((p) => ({ ...p, kind: "project" as const })),
			...emptyWorkspaces.map((w) => ({ ...w, kind: "workspace" as const })),
		],
		filingDigest: {
			since,
			total,
			corrected,
			correctionRate: total ? corrected / total : null,
		},
	};
}
