import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Collection, PageSection, SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { type SiteHistory, VersionTime } from "@/components/site-metadata";
import type { useSiteDocsWorkspace } from "@/components/use-site-docs-workspace";
import { sentenceCase } from "@/lib/format";
import { absoluteTime, normalizeD1Timestamp } from "@/lib/time";

type DocsWorkspace = ReturnType<typeof useSiteDocsWorkspace>;

function docsBuildFailureReason(error: string) {
	const message = error.replace(/\u001b\[[0-9;]*m/g, "");
	if (/Missing required title in frontmatter/i.test(message)) {
		const file = message.match(/([^/\\\s:()[\]"'`]+\.mdx?)\b/i)?.[1];
		return file ? `Page ${file} needs a title` : "A page needs a title";
	}
	const firstLine = message.trim().split(/\r?\n/, 1)[0] ?? "";
	return firstLine.length > 120 ? `${firstLine.slice(0, 117)}…` : firstLine;
}

function DocsBuildActions({
	workspace: {
		docs,
		buildPreview,
		isPublishingBuild,
		firstPublication,
		showGitHubReconnect,
	},
}: {
	workspace: DocsWorkspace;
}) {
	return (
		<div className="flex flex-wrap items-center gap-3">
			<Button
				variant="outline"
				disabled={buildPreview.isPending || isPublishingBuild || docs.isPending}
				onClick={() => buildPreview.mutate()}
			>
				{isPublishingBuild
					? "Building and publishing…"
					: firstPublication
						? "Build and publish"
						: "Build preview"}
			</Button>
			<div role="status" className="type-tedix-control">
				{showGitHubReconnect ? (
					<Link
						href="/admin/connections?q=GitHub"
						target="_blank"
						rel="noreferrer"
						className="inline-flex items-center"
					>
						Reconnect GitHub
					</Link>
				) : null}
			</div>
		</div>
	);
}

function DocsVersions({
	workspace: { docs, publish },
	canManage,
}: {
	workspace: DocsWorkspace;
	canManage: boolean;
}) {
	const data = docs.data;
	return (
		<>
			{docs.isPending ? <ListSkeleton /> : null}
			{docs.isError ? (
				<LoadError
					title="Documentation builds are unavailable"
					error={docs.error}
					retrying={docs.isFetching}
					onRetry={() => void docs.refetch()}
				/>
			) : null}
			{data?.builds.length ? (
				<Collection>
					{data.builds.map((build) => {
						const live = data.site.activeBuildId === build.id;
						const release = data.releases.find(
							(release) => release.buildId === build.id,
						);
						return (
							<li
								key={build.id}
								className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
							>
								<div>
									<Text role="body" className="break-all">
										{release?.createdAt ? (
											<>
												Published <VersionTime date={release.createdAt} />
											</>
										) : (
											"Unpublished version"
										)}
									</Text>
									<Text as="p" role="caption" tone="secondary">
										Built {absoluteTime(normalizeD1Timestamp(build.createdAt))}
										{build.status !== "complete"
											? ` · ${sentenceCase(build.status)}`
											: ""}
									</Text>
									{build.status === "failed" && build.error?.trim() ? (
										<details className="mt-1 type-tedix-body">
											<summary className="cursor-pointer break-words">
												{docsBuildFailureReason(build.error)}
											</summary>
											<pre className="mt-2 whitespace-pre-wrap break-all">
												{build.error}
											</pre>
										</details>
									) : null}
								</div>
								<div className="flex items-center gap-2">
									{live ? (
										<Badge variant="outline">Live</Badge>
									) : build.status === "complete" && canManage ? (
										<Button
											size="sm"
											variant="outline"
											disabled={publish.isPending}
											onClick={() =>
												publish.mutate({
													buildId: build.id,
													rollback: Boolean(release),
												})
											}
										>
											{release ? "Roll back" : "Make live"}
										</Button>
									) : null}
								</div>
							</li>
						);
					})}
				</Collection>
			) : docs.isSuccess ? (
				<Text role="body" tone="secondary">
					No versions yet.
				</Text>
			) : null}
		</>
	);
}

function CmsVersions({ history }: { history: SiteHistory }) {
	const points = history.data?.recoveryPoints ?? [];
	return (
		<>
			{history.isPending ? <ListSkeleton /> : null}
			{points.length ? (
				<Collection>
					{points.map((point) => (
						<li
							key={point.id}
							className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
						>
							<div>
								<Text role="body">
									{/^\d+$/.test(point.id) ? `Version ${point.id}` : "Version"}
								</Text>
								{point.createdAt ? (
									<Text as="p" role="caption" tone="secondary">
										{absoluteTime(normalizeD1Timestamp(point.createdAt))}
									</Text>
								) : null}
							</div>
							{point.active ? <Badge variant="outline">Live</Badge> : null}
						</li>
					))}
				</Collection>
			) : history.isSuccess ? (
				<Text role="body" tone="secondary">
					No versions yet.
				</Text>
			) : null}
		</>
	);
}

export function SiteVersions({
	history,
	workspace,
	canManage,
}: {
	history: SiteHistory;
	workspace?: DocsWorkspace;
	canManage: boolean;
}) {
	const candidates = history.data?.themeCandidates;
	return (
		<PageSection>
			<SectionTitle>Versions</SectionTitle>
			{candidates?.length ? (
				<Collection>
					{candidates.map((candidate) => (
						<li
							key={candidate.id}
							className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
						>
							<div>
								<Text role="body">Version {candidate.version}</Text>
								<Text as="p" role="caption" tone="secondary">
									{candidate.predecessorMatches
										? "Ready to go live"
										: "The live version changed; create a new preview"}
								</Text>
							</div>
							<Link
								href={candidate.previewUrl}
								target="_blank"
								rel="noreferrer"
							>
								Preview
							</Link>
						</li>
					))}
				</Collection>
			) : null}
			{workspace && canManage ? (
				<DocsBuildActions workspace={workspace} />
			) : null}
			{history.isError ? (
				<LoadError
					title="Versions are unavailable"
					error={history.error}
					retrying={history.isFetching}
					onRetry={() => void history.refetch()}
				/>
			) : null}
			{workspace ? (
				<DocsVersions workspace={workspace} canManage={canManage} />
			) : (
				<CmsVersions history={history} />
			)}
		</PageSection>
	);
}
