import type { DocsChange } from "@tedix/api-contract/contracts/docs";
import { DocsChangeReview } from "@/components/docs-change-review";
import { LoadError } from "@/components/kumo/alert";
import { PageSection, SectionTitle } from "@/components/kumo/page";
import { ListSkeleton } from "@/components/list-skeleton";
import { SiteImportRepository } from "@/components/site-import-repository";
import type { useSiteDocsWorkspace } from "@/components/use-site-docs-workspace";

export function SiteDocsProposals({
	siteId,
	docs,
	proposals,
	canManage,
}: {
	siteId: string;
	docs: ReturnType<typeof useSiteDocsWorkspace>["docs"];
	proposals: DocsChange[];
	canManage: boolean;
}) {
	return (
		<>
			{canManage ? <SiteImportRepository siteId={siteId} /> : null}
			<PageSection>
				<SectionTitle>Proposed changes</SectionTitle>
				{docs.isPending ? <ListSkeleton /> : null}
				{docs.isError ? (
					<LoadError
						title="Proposed changes are unavailable"
						error={docs.error}
						retrying={docs.isFetching}
						onRetry={() => void docs.refetch()}
					/>
				) : null}
				{docs.data ? (
					<DocsChangeReview
						siteId={siteId}
						changes={proposals}
						canBuild={canManage}
						canCommit={canManage}
					/>
				) : null}
			</PageSection>
		</>
	);
}
