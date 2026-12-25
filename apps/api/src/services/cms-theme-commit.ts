import {
	parseThemeCommitEvidenceUri,
	THEME_COMMIT_EVIDENCE_KIND,
	ThemeCommitReleaseSchema,
} from "@tedix/api-contract/schemas/site-versions";
import type { WorkAttemptSettlement } from "@tedix/api-contract/schemas/work-attempts";
import { listCmsSitesByOrganization } from "@tedix/db/queries/cms-sites/records";
import { getWorkItemEvidence } from "@tedix/db/queries/work-items/evidence";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { cmsSiteHeaders } from "@tedix/worker-kit/request-auth";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";

/**
 * Why a CMS theme commit does not prove this Attempt's result, or undefined
 * when it does. The commit receipt and the active theme version are read from
 * the organization's own CMS sites, never taken from the caller.
 */
export async function themeCommitProblem(
	context: BaseContext,
	work: WorkItem,
	attemptId: string,
	proof: Extract<WorkAttemptSettlement, { mode: "cms_theme_commit" }>,
): Promise<string | undefined> {
	const evidence = await getWorkItemEvidence(context.db, {
		orgId: work.orgId,
		workItemId: work.id,
		evidenceId: proof.evidenceId,
	});
	const cited = parseThemeCommitEvidenceUri(proof.evidenceUri);
	if (
		evidence?.attemptId !== attemptId ||
		evidence.kind !== THEME_COMMIT_EVIDENCE_KIND ||
		evidence.uri !== proof.evidenceUri ||
		!cited
	)
		return "Submit cms_theme_commit evidence on this Attempt as tedix://cms/theme-commits/<commit>/receipts/<jobId>, with the values commit_theme_artifact_files returned.";

	const sites = await listCmsSitesByOrganization(context.db, work.orgId);
	const releases = await Promise.all(
		sites.map(async ({ slug }) => {
			const response = await context.env.CMS.fetch(
				new Request(
					`https://cms.internal/api/internal/deployments/${encodeURIComponent(slug)}/theme-commits/${cited.jobId}`,
					{
						headers: {
							Authorization: `Bearer ${context.env.PLATFORM_SERVICE_TOKEN}`,
							...cmsSiteHeaders(slug),
						},
					},
				),
			);
			// An unreadable site proves nothing either way; the caller retries.
			if (!response.ok)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"The CMS theme commit could not be read. Retry the settlement.",
				);
			return ThemeCommitReleaseSchema.parse(await response.json());
		}),
	);
	const release = releases.find(
		({ receipt }) => receipt?.commit === cited.commit,
	);
	if (!release?.receipt)
		return `No commit_theme_artifact_files receipt ${cited.jobId} for theme commit ${cited.commit} exists on this organization's CMS sites.`;
	if (Date.parse(release.receipt.committedAt) < Date.parse(work.createdAt))
		return `Theme commit ${cited.commit} was made before this Work existed.`;
	if (release.activeVersion === null)
		return `Theme commit ${cited.commit} is not in the active theme version. Release it, confirm it with theme_list_versions, then settle again.`;
}
