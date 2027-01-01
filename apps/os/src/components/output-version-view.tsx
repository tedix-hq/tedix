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
import type { SheetVersionRecovery } from "@/lib/sheet-version-recovery";
import { absoluteTime } from "@/lib/time";
import type { DocumentVersionChange } from "@/lib/version-changes";

// Comparing documents reads them with the editor's schema, which only someone
// who opens an earlier version needs to load.
const VersionChanges = lazy(
	() => import("@/components/output-version-changes"),
);

const SheetVersionEdit = lazy(() =>
	import("@/components/output-version-changes").then((module) => ({
		default: module.SheetVersionEdit,
	})),
);

const DocumentComparisonReview = lazy(
	() => import("@/components/document-comparison-review"),
);
const ComparisonDecisionNote = lazy(() =>
	import("@/components/document-comparison-review").then((module) => ({
		default: module.ComparisonDecisionNote,
	})),
);

export type RestoreRequest = {
	revision: number;
	base: { id: string; revision: number };
	part?: DocumentVersionChange | SheetVersionRecovery;
};

/** One earlier version, read-only. */
export function VersionView({
	outputId,
	revision,
	isCurrent,
	note,
	saved,
	older,
	newer,
	onView,
	onBack,
	onRestore,
	backLabel = "All versions",
}: {
	outputId: string;
	revision: number;
	isCurrent: boolean;
	note?: string | null;
	saved?: { by: string; at: string };
	/** The versions saved just before and after this one. */
	older?: number;
	newer?: number;
	onView: (revision: number) => void;
	onBack: () => void;
	onRestore?: (request: RestoreRequest) => void;
	backLabel?: string;
}) {
	const version = useQuery(
		osQuery.osWorkspaces.outputs.history.queryOptions({
			input: { outputId, revision },
		}),
	);
	const current = useQuery(
		osQuery.osWorkspaces.outputs.get.queryOptions({
			input: { outputId },
			enabled: !isCurrent && !!onRestore,
			refetchOnMount: "always",
		}),
	);
	const content = version.data?.revisions[0]?.content;
	const savedRevision = version.data?.revisions[0];
	const previous = useQuery(
		osQuery.osWorkspaces.outputs.history.queryOptions({
			input: { outputId, revision: older },
			enabled: older !== undefined && content?.kind === "sheet",
		}),
	);
	const before = previous.data?.revisions[0]?.content;
	const base =
		!isCurrent && !current.isError ? current.data?.currentRevision : undefined;
	const following = useQuery(
		osQuery.osWorkspaces.outputs.history.queryOptions({
			input: { outputId, revision: newer },
			enabled:
				!!onRestore && newer === revision + 1 && content?.kind === "sheet",
		}),
	);
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<Button variant="outline" size="sm" onClick={onBack}>
					<ArrowLeft size={14} /> {backLabel}
				</Button>
				{!version.isError && content?.kind === "document" && content.file && (
					<CopyFileVersionLink outputId={outputId} revision={revision} />
				)}
				{onRestore && !version.isError && content && base?.content && (
					<Button size="sm" onClick={() => onRestore({ revision, base })}>
						Restore this version
					</Button>
				)}
				<Button
					variant="outline"
					size="sm"
					disabled={older === undefined}
					onClick={() => older !== undefined && onView(older)}
				>
					Older
				</Button>
				<Button
					variant="outline"
					size="sm"
					disabled={newer === undefined}
					onClick={() => newer !== undefined && onView(newer)}
				>
					Newer
				</Button>
			</div>
			{saved && (
				<Text as="p" role="label" tone="secondary" className="wrap-anywhere">
					{saved.by} · <time dateTime={saved.at}>{absoluteTime(saved.at)}</time>
				</Text>
			)}
			{note && (
				<Collapsible>
					<CollapsibleDefaultTrigger>Version note</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						{note.startsWith("Comparison review: ") ? (
							<Suspense fallback={<ListSkeleton rows={1} rowClassName="h-4" />}>
								<ComparisonDecisionNote note={note} outputId={outputId} />
							</Suspense>
						) : (
							<Text
								as="p"
								role="body"
								tone="secondary"
								className="wrap-anywhere"
							>
								{note}
							</Text>
						)}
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
					{content.kind === "sheet" && before?.kind === "sheet" && (
						<Suspense fallback={<ListSkeleton rows={1} rowClassName="h-4" />}>
							<SheetVersionEdit before={before} after={content} />
						</Suspense>
					)}
					{onRestore &&
						!isCurrent &&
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
								{current.data?.output?.workspaceId &&
								base.content.kind === "document" &&
								content.kind === "document" &&
								savedRevision ? (
									<DocumentComparisonReview
										outputId={outputId}
										workspaceId={current.data.output.workspaceId}
										base={{ ...base, content: base.content }}
										earlier={{ ...savedRevision, content }}
										onRestorePart={(part) =>
											onRestore({ revision, base, part })
										}
									/>
								) : (
									<VersionChanges
										current={base.content}
										earlier={content}
										following={
											newer === revision + 1
												? following.data?.revisions[0]?.content
												: undefined
										}
										onRestorePart={(part) =>
											onRestore({ revision, base, part })
										}
										onRecoverSheet={(part) =>
											onRestore({ revision, base, part })
										}
									/>
								)}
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
