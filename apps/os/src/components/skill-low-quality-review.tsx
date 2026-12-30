import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Collection, PageSection } from "@/components/kumo/page";
import { Pagination } from "@/components/kumo/pagination";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { skillLowQualityQueryOptions } from "@/lib/query-options/skills";
import { SKILLS_PAGE_SIZE } from "@/lib/skills-search";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export function SkillLowQualityReview({
	organizationId,
}: {
	organizationId: string;
}) {
	const context = useOsOperationalContext().data;
	if (
		context?.organization.id !== organizationId ||
		!context.authority.permissions.includes("tedis:update")
	)
		return null;
	const role = context.authority.role;
	return (
		<SkillLowQualityList canArchive={role === "owner" || role === "admin"} />
	);
}

function SkillLowQualityList({ canArchive }: { canArchive: boolean }) {
	const [page, setPage] = useState(1);
	const offset = (page - 1) * SKILLS_PAGE_SIZE;
	const report = useQuery(
		skillLowQualityQueryOptions(SKILLS_PAGE_SIZE, offset),
	);
	const queryClient = useQueryClient();
	const archive = useMutation({
		mutationFn: ({ id }: { id: string; title: string }) =>
			osApi.skills.archive({ id }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
	});
	const candidates = report.data?.candidates ?? [];
	const total = report.data?.total ?? 0;
	const lastPage = Math.max(1, Math.ceil(total / SKILLS_PAGE_SIZE));

	return (
		<PageSection>
			{archive.isSuccess && (
				<Text as="p" role="body" aria-live="polite">
					Archived {archive.variables.title}.
				</Text>
			)}
			{archive.isError && (
				<Text as="p" role="body" aria-live="polite">
					Couldn’t archive {archive.variables?.title}. Review the updated audit
					before trying again.
				</Text>
			)}
			<ListState
				query={report}
				label="low-quality skills"
				isEmpty={candidates.length === 0}
				empty={
					page > lastPage ? (
						<ListEmpty
							title="No skills on this page"
							description="The audit has fewer pages now."
							action={
								<Button variant="outline" onClick={() => setPage(lastPage)}>
									Back to review results
								</Button>
							}
						/>
					) : (
						<ListEmpty
							title="The audit found no low-quality skills"
							description="The review covers skills that are turned on. Drafts and archived skills are left out."
						/>
					)
				}
			>
				<Collection aria-label="Low-quality skills">
					{candidates.map((candidate) => (
						<li key={candidate.id} className="flex items-start gap-4 px-4 py-3">
							<div className="min-w-0 flex-1 wrap-break-word">
								<Link variant="record" href={`/skills/${candidate.id}`}>
									{candidate.title}
								</Link>
								<ul className="mt-1 list-disc ps-4 text-kumo-subtle type-tedix-label">
									{candidate.reasons.map((reason) => (
										<li key={reason.code}>{reason.note}</li>
									))}
								</ul>
								{candidate.inUse?.length ? (
									<Text as="p" role="label">
										Used by {candidate.inUse.join(", ")}
									</Text>
								) : null}
							</div>
							{canArchive && !candidate.inUse?.length && (
								<Button
									variant="outline"
									aria-label={`Archive ${candidate.title}`}
									disabled={
										archive.isPending || report.isFetching || report.isError
									}
									onClick={() => archive.mutate(candidate)}
								>
									Archive
								</Button>
							)}
						</li>
					))}
				</Collection>
			</ListState>
			{report.data?.warnings.map((warning) => (
				<Text key={warning} as="p" role="label" tone="secondary">
					{warning}
				</Text>
			))}
			{total > SKILLS_PAGE_SIZE && page <= lastPage && (
				<Pagination
					page={page}
					perPage={SKILLS_PAGE_SIZE}
					totalCount={total}
					setPage={setPage}
				>
					<Pagination.Info />
					<Pagination.Controls controls="simple" />
				</Pagination>
			)}
		</PageSection>
	);
}
