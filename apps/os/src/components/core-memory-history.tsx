import {
	useMutation,
	useQuery,
	type UseQueryResult,
} from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { CoreVersion, CoreVersions } from "@/components/core-memory-diff";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	authorName,
	ReviewBadge,
	When,
} from "@/components/memory-revision-details";
import { osApi } from "@/lib/api";
import { formatCount } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { tediCoreMemoryRevisionsQueryOptions } from "@/lib/query-options/memory";

type Revision = Awaited<
	ReturnType<typeof osApi.tediMemory.listRevisions>
>["revisions"][number];

export function CoreMemoryHistory({
	tediId,
	versions,
	people,
	onChanged,
}: {
	tediId: string;
	versions: UseQueryResult<CoreVersions>;
	people: ReadonlyMap<string, string>;
	onChanged: () => Promise<unknown>;
}) {
	const revisions = useQuery(tediCoreMemoryRevisionsQueryOptions(tediId));
	const reviews = useMemo(() => {
		const byVersion = new Map<number, Revision>();
		for (const revision of revisions.data?.revisions ?? [])
			byVersion.set(revision.revision, revision);
		return byVersion;
	}, [revisions.data]);
	const waiting = (revisions.data?.revisions ?? []).filter(
		(revision) => revision.review === "pending",
	).length;
	const listed = versions.data?.versions ?? [];

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Memory history</SectionTitle>
					<SectionDescription>
						Each change to core memory, who made it, and whether it was
						approved. Restoring a version saves it as the newest one.
					</SectionDescription>
				</SectionHeading>
				{waiting > 0 ? (
					<Badge variant="info">{formatCount(waiting)} to review</Badge>
				) : null}
			</SectionHeader>
			{versions.isPending && <ListSkeleton rows={2} />}
			{(versions.isError || revisions.isError) && (
				<LoadError
					title="Memory history is unavailable"
					error={versions.error ?? revisions.error}
					onRetry={() => {
						void versions.refetch();
						void revisions.refetch();
					}}
					retrying={versions.isFetching || revisions.isFetching}
				/>
			)}
			{versions.data && listed.length === 0 && (
				<Text as="p" role="body" tone="secondary" className="m-0">
					Core memory has not changed yet.
				</Text>
			)}
			{listed.length > 0 && (
				<ul className="m-0 grid list-none gap-1 p-0">
					{listed.map((version, index) => (
						<VersionRow
							key={version.version}
							tediId={tediId}
							version={version}
							current={index === 0}
							revision={reviews.get(version.version)}
							people={people}
							onChanged={onChanged}
						/>
					))}
				</ul>
			)}
		</PageSection>
	);
}

function VersionRow({
	tediId,
	version,
	current,
	revision,
	people,
	onChanged,
}: {
	tediId: string;
	version: CoreVersion;
	current: boolean;
	revision: Revision | undefined;
	people: ReadonlyMap<string, string>;
	onChanged: () => Promise<unknown>;
}) {
	const [failure, setFailure] = useState<string | null>(null);
	const review = useMutation({
		mutationFn: (decision: "approve" | "reject") =>
			osApi.tediMemory.reviewRevision({
				tediId,
				revisionId: revision!.revisionId,
				decision,
			}),
		onSuccess: () => {
			setFailure(null);
			return onChanged();
		},
		onError: (error) => setFailure(errorMessage(error)),
	});
	const restore = useMutation({
		mutationFn: () =>
			osApi.tediMemory.restoreCoreVersion({
				tediId,
				version: version.version,
			}),
		onSuccess: () => {
			setFailure(null);
			return onChanged();
		},
		onError: (error) => setFailure(errorMessage(error)),
	});
	const busy = review.isPending || restore.isPending;

	return (
		<Surface
			render={<li aria-label={`Version ${version.version}`} />}
			className="grid min-w-0 gap-1.5 overflow-hidden border-kumo-hairline px-3 py-2.5"
		>
			<span className="flex flex-wrap items-center gap-1.5">
				<Text as="span" role="body" tone="strong" weight="medium">
					Version {version.version}
				</Text>
				{current && <Badge variant="secondary">Current</Badge>}
				<ReviewBadge review={revision?.review} />
			</span>
			<Text as="p" role="label" tone="secondary" className="m-0">
				{authorName(version.changedBy, people)} ·{" "}
				<When iso={version.createdAt} />
				{version.change ? ` · ${version.change}` : ""}
			</Text>
			{revision?.reviewedBy && revision.reviewedAt && (
				<Text as="p" role="label" tone="secondary" className="m-0">
					{revision.review === "approved" ? "Approved" : "Rejected"} by{" "}
					{people.get(revision.reviewedBy) ?? "a teammate"}{" "}
					<When iso={revision.reviewedAt} />
				</Text>
			)}
			<Collapsible>
				<CollapsibleDefaultTrigger className="min-h-11">
					Show this version
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<dl className="m-0 grid gap-1.5">
						{version.sections.map((section) => (
							<div key={section.key} className="grid gap-0.5">
								<Text as="dt" role="label" tone="strong">
									{section.title}
								</Text>
								<Text
									as="dd"
									role="body"
									tone={section.text ? undefined : "secondary"}
									className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
								>
									{section.text || "Nothing here."}
								</Text>
							</div>
						))}
					</dl>
				</CollapsibleDefaultContent>
			</Collapsible>
			{(revision?.review === "pending" || !current) && (
				<span className="flex flex-wrap gap-2">
					{revision?.review === "pending" && (
						<>
							<Button
								size="sm"
								variant="secondary"
								disabled={busy}
								onClick={() => review.mutate("approve")}
							>
								Approve
							</Button>
							<Button
								size="sm"
								variant="ghost"
								disabled={busy}
								onClick={() => review.mutate("reject")}
							>
								Reject
							</Button>
						</>
					)}
					{!current && (
						<Button
							size="sm"
							variant="outline"
							disabled={busy}
							onClick={() => restore.mutate()}
						>
							{restore.isPending ? "Restoring…" : "Restore this version"}
						</Button>
					)}
				</span>
			)}
			{failure && (
				<Text as="p" role="label" tone="error" className="m-0">
					{failure}
				</Text>
			)}
		</Surface>
	);
}
