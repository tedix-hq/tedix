import { ArrowLeft } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { LoadingArea } from "@/components/loading-area";
import { SavedOutputContentView } from "@/components/saved-output-content";
import { CopyFileVersionLink } from "@/components/sheet-source-file-view";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { osQuery } from "@/lib/os-query-options";
import type { DocumentVersionChange } from "@/lib/version-changes";

// Comparing documents reads them with the editor's schema, which only someone
// who opens an earlier version needs to load.
const VersionChanges = lazy(
	() => import("@/components/output-version-changes"),
);

export type RestoreRequest = {
	revision: number;
	base: { id: string; revision: number };
	part?: DocumentVersionChange;
};

/** One earlier version, read-only. */
export function VersionView({
	outputId,
	revision,
	isCurrent,
	note,
	onBack,
	onRestore,
}: {
	outputId: string;
	revision: number;
	isCurrent: boolean;
	note?: string | null;
	onBack: () => void;
	onRestore: (request: RestoreRequest) => void;
}) {
	const version = useQuery(
		osQuery.osWorkspaces.outputs.history.queryOptions({
			input: { outputId, revision },
		}),
	);
	const current = useQuery(
		osQuery.osWorkspaces.outputs.get.queryOptions({
			input: { outputId },
			enabled: !isCurrent,
		}),
	);
	const base =
		!isCurrent && !current.isError ? current.data?.currentRevision : undefined;
	const content = version.data?.revisions[0]?.content;
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<Button variant="outline" size="sm" onClick={onBack}>
					<ArrowLeft size={14} /> All versions
				</Button>
				{!version.isError && content?.kind === "document" && content.file && (
					<CopyFileVersionLink outputId={outputId} revision={revision} />
				)}
				{!version.isError && content && base?.content && (
					<Button size="sm" onClick={() => onRestore({ revision, base })}>
						Restore this version
					</Button>
				)}
			</div>
			{note && (
				<Collapsible>
					<CollapsibleDefaultTrigger>Version note</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<Text as="p" role="body" tone="secondary" className="wrap-anywhere">
							{note}
						</Text>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			{version.isPending ? (
				<LoadingArea label="Loading version" />
			) : version.isError || !content ? (
				<LoadError
					title={
						version.isError
							? fileActionRefusal(version.error, "open this version")
							: "That version is no longer available."
					}
					onRetry={() => version.refetch()}
					retrying={version.isFetching}
				/>
			) : (
				<div className="grid gap-4">
					{!isCurrent &&
						!(content.kind === "document" && content.file) &&
						(current.isPending ? (
							<ListSkeleton rows={2} rowClassName="h-4" />
						) : !base?.content ? (
							<LoadError
								title="Changes could not be loaded"
								error={current.error}
								onRetry={() => current.refetch()}
								retrying={current.isFetching}
							/>
						) : (
							<Suspense fallback={<ListSkeleton rows={2} rowClassName="h-4" />}>
								<VersionChanges
									current={base.content}
									earlier={content}
									onRestorePart={(part) => onRestore({ revision, base, part })}
								/>
							</Suspense>
						))}
					<div data-version-content className="min-w-0 overflow-x-auto">
						<SavedOutputContentView outputId={outputId} content={content} />
					</div>
				</div>
			)}
		</>
	);
}
