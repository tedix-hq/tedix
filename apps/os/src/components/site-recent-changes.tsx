import type { DocsRelease } from "@tedix/api-contract/contracts/docs";
import { LoadError } from "@/components/kumo/alert";
import { Collection, PageSection, SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { type SiteHistory, VersionTime } from "@/components/site-metadata";

export function SiteRecentChanges({
	history,
	siteType,
	releases,
}: {
	history: SiteHistory;
	siteType: "docs" | "cms";
	releases?: DocsRelease[];
}) {
	const changes = [...(history.data?.recoveryPoints ?? [])].sort((a, b) =>
		(b.createdAt ?? "").localeCompare(a.createdAt ?? ""),
	);
	return (
		<PageSection>
			<SectionTitle>Recent changes</SectionTitle>
			{history.isPending ? <ListSkeleton /> : null}
			{history.isError ? (
				<LoadError
					title="Changes are unavailable"
					error={history.error}
					retrying={history.isFetching}
					onRetry={() => void history.refetch()}
				/>
			) : null}
			{changes.length ? (
				<Collection>
					{changes.slice(0, 5).map((point) => {
						const release = releases?.find(
							(release) => release.buildId === point.id,
						);
						const date = release?.createdAt ?? point.createdAt;
						return (
							<li
								key={point.id}
								className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
							>
								<span>
									{date ? (
										<>
											{siteType === "docs" && !release ? "Built" : "Published"}{" "}
											<VersionTime date={date} />
										</>
									) : siteType === "cms" && /^\d+$/.test(point.id) ? (
										`Version ${point.id}`
									) : (
										"Version"
									)}
								</span>
							</li>
						);
					})}
				</Collection>
			) : history.isSuccess ? (
				<Text role="body" tone="secondary">
					No changes yet.
				</Text>
			) : null}
		</PageSection>
	);
}
