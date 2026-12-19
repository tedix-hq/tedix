import { ArrowLeft } from "@phosphor-icons/react";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { toast } from "@/components/kumo/toast";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";
import { SavedOutputContentView } from "@/components/saved-output-content";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { isConflictError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { describeVersionChanges } from "@/lib/version-changes";
import { absoluteTime, relativeTime } from "@/lib/time";
import { ListSkeleton } from "@/components/list-skeleton";
import { LoadingArea } from "@/components/loading-area";

interface VersionRow {
	revision: number;
	note: string | null;
	createdAt: string;
	createdByKind: "user" | "tedi" | "external_agent" | "service";
	author?: { name: string; self: boolean };
	savedBy?: { name: string | null; email: string };
}

type RestoreRequest = {
	revision: number;
	base: { id: string; revision: number };
};

/** Who saved a version, in the words the list shows. */
export function versionSavedBy(version: VersionRow): string {
	if (version.savedBy)
		return `${version.savedBy.name ?? version.savedBy.email} (share link)`;
	if (version.author) return version.author.self ? "You" : version.author.name;
	if (version.createdByKind === "user") return "A person";
	if (version.createdByKind === "service") return "An automation";
	return "An agent";
}

/**
 * Save an earlier version's content as the file's newest version. History
 * only grows: the versions in between stay where they are.
 */
async function restoreVersion(
	outputId: string,
	{ revision, base }: RestoreRequest,
) {
	const earlier = await osApi.osWorkspaces.outputs.history({
		outputId,
		revision,
	});
	const content = earlier.revisions.find(
		(item) => item.revision === revision,
	)?.content;
	if (!content) throw new Error("That version is no longer available.");
	return osApi.osWorkspaces.outputs.revise({
		outputId,
		content,
		expectedRevisionId: base.id,
		expectedRevision: base.revision,
		note: `Restored version ${revision}`,
	});
}

/**
 * What restoring would change: the current version against this one. Marked
 * with words and symbols as well as colour.
 */
function VersionChanges({
	current,
	earlier,
}: {
	current: Parameters<typeof describeVersionChanges>[0];
	earlier: Parameters<typeof describeVersionChanges>[1];
}) {
	const changes = describeVersionChanges(current, earlier);
	return (
		<section data-version-changes aria-label="Changes from the current version">
			<Text as="h3" role="body" className="font-medium">
				Changes from the current version
			</Text>
			{changes.kind === "none" && (
				<Text as="p" role="label" tone="secondary">
					Nothing differs from the current version.
				</Text>
			)}
			{changes.kind === "summary" && (
				<ul className="list-disc pl-5">
					{changes.sentences.map((sentence) => (
						<li key={sentence}>
							<Text as="span" role="label" tone="secondary">
								{sentence}
							</Text>
						</li>
					))}
				</ul>
			)}
			{changes.kind === "lines" && (
				<>
					<Text as="p" role="label" tone="secondary">
						Restoring adds {changes.added} and removes {changes.removed}{" "}
						{changes.added + changes.removed === 1 ? "block" : "blocks"}{" "}
						compared with today.
					</Text>
					<ul className="grid gap-1" aria-label="Changed blocks">
						{changes.lines.map((line, index) => (
							<li
								key={index}
								data-change={line.kind}
								className={`whitespace-pre-wrap rounded px-2 py-1 [overflow-wrap:anywhere] ${
									line.kind === "added"
										? "bg-kumo-success-tint"
										: line.kind === "removed"
											? "bg-kumo-danger-tint line-through"
											: "text-kumo-subtle"
								}`}
							>
								<span className="font-medium">
									{line.kind === "added"
										? "+ Added by restoring: "
										: line.kind === "removed"
											? "− Removed by restoring: "
											: ""}
								</span>
								{line.text}
							</li>
						))}
					</ul>
				</>
			)}
		</section>
	);
}

/** One earlier version, read-only. */
function VersionView({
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
							<VersionChanges current={base.content} earlier={content} />
						))}
					<div data-version-content className="min-w-0 overflow-x-auto">
						<SavedOutputContentView outputId={outputId} content={content} />
					</div>
				</div>
			)}
		</>
	);
}

/**
 * Every saved version of a file, newest first: who saved it, when, and its
 * note. A version can be read without changing anything, or restored.
 */
export function OutputVersionHistoryDialog({
	outputId,
	title,
	onClose,
}: {
	outputId: string;
	title: string;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(true);
	const [viewing, setViewing] = useState<number | null>(null);
	// Keep the previewed revision fixed while confirming, even if queries refresh.
	const [asked, setAsked] = useState<RestoreRequest | null>(null);
	const [confirming, setConfirming] = useState(false);
	const history = useInfiniteQuery(
		osQuery.osWorkspaces.outputs.history.infiniteOptions({
			input: (beforeRevision: number | undefined) => ({
				outputId,
				beforeRevision,
			}),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextBeforeRevision ?? undefined,
		}),
	);
	const versions = history.data?.pages.flatMap((page) => page.revisions) ?? [];
	const currentRevision = versions[0];
	const restore = useMutation({
		mutationFn: (request: RestoreRequest) => restoreVersion(outputId, request),
		onError: async (error) => {
			if (!isConflictError(error)) return;
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.outputs.history.key({
						input: { outputId },
					}),
				}),
				queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.outputs.get.key({
						input: { outputId },
					}),
				}),
			]);
		},
		onSuccess: async () => {
			toast.success(`Restored a version of “${title}”`);
			setConfirming(false);
			setViewing(null);
			// Every read of the files, including this paged list of versions.
			await queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.outputs.key(),
			});
		},
	});
	const conflict = isConflictError(restore.error);
	const askRestore = (request: RestoreRequest) => {
		restore.reset();
		setAsked(request);
		setConfirming(true);
	};
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => !next && setOpen(false)}
			onOpenChangeComplete={(next) => !next && onClose()}
		>
			<DialogContent size={viewing === null ? "base" : "xl"}>
				<DialogHeader>
					<DialogTitle>
						{viewing === null ? "Version history" : `Version ${viewing}`}
					</DialogTitle>
					<DialogDescription className="wrap-anywhere">
						{title}
					</DialogDescription>
				</DialogHeader>
				{viewing !== null ? (
					<VersionView
						outputId={outputId}
						revision={viewing}
						isCurrent={viewing === currentRevision?.revision}
						note={
							versions.find((version) => version.revision === viewing)?.note
						}
						onBack={() => setViewing(null)}
						onRestore={askRestore}
					/>
				) : history.isPending ? (
					<ListSkeleton rows={2} rowClassName="h-12" />
				) : history.isError ? (
					<LoadError
						title="Could not load version history"
						help={fileActionRefusal(history.error, "show this file's versions")}
						onRetry={() => history.refetch()}
						retrying={history.isFetching}
					/>
				) : !versions.length ? (
					<Text as="p" role="body" tone="secondary">
						No versions yet. Saved changes will appear here.
					</Text>
				) : (
					<>
						<ol
							className="m-0 list-none divide-y divide-kumo-hairline p-0"
							aria-label="Versions"
						>
							{versions.map((version) => (
								<li
									key={version.revision}
									data-version={version.revision}
									className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2.5"
								>
									<div className="grid min-w-0 gap-0.5">
										<span className="flex flex-wrap items-center gap-2">
											<Text as="span" role="body" className="font-medium">
												Version {version.revision}
											</Text>
											{version.revision === currentRevision?.revision && (
												<Badge variant="secondary">Current</Badge>
											)}
										</span>
										<Text
											as="span"
											role="label"
											tone="secondary"
											className="wrap-anywhere"
										>
											{versionSavedBy(version)} ·{" "}
											<time
												dateTime={version.createdAt}
												title={absoluteTime(version.createdAt)}
											>
												{relativeTime(version.createdAt)}
											</time>
										</Text>
									</div>
									<div className="flex shrink-0 items-center gap-2">
										<Button
											variant="outline"
											size="sm"
											aria-label={`View version ${version.revision}`}
											onClick={() => setViewing(version.revision)}
										>
											View
										</Button>
										{currentRevision &&
											version.revision !== currentRevision.revision && (
												<Button
													variant="outline"
													size="sm"
													aria-label={`Restore version ${version.revision}`}
													onClick={() =>
														askRestore({
															revision: version.revision,
															base: currentRevision,
														})
													}
												>
													Restore this version
												</Button>
											)}
									</div>
								</li>
							))}
						</ol>
						{history.hasNextPage && (
							<Button
								variant="outline"
								size="sm"
								loading={history.isFetchingNextPage}
								disabled={history.isFetchingNextPage}
								onClick={() => void history.fetchNextPage()}
							>
								Show older versions
							</Button>
						)}
					</>
				)}
				{/* Inside this dialog, so confirming counts as part of it and does
					    not close it as a click outside would. */}
				<ConfirmDialog
					open={confirming}
					onOpenChange={(open) => {
						if (!open && conflict) setViewing(null);
						setConfirming(open);
					}}
					title={`Restore version ${asked?.revision}?`}
					description={
						<span className="block wrap-anywhere">
							Restoring “{title}” saves a new copy of version {asked?.revision}.
							Every version stays in the history.
						</span>
					}
					confirmLabel="Restore"
					retryLabel={conflict ? undefined : "Try again"}
					cancelLabel={conflict ? "Back to version history" : undefined}
					pendingLabel="Restoring…"
					isPending={restore.isPending}
					confirmDisabled={conflict}
					error={
						conflict
							? "This file changed before it could be restored. Review the latest version before trying again."
							: restore.isError
								? fileActionRefusal(restore.error, "restore this version")
								: undefined
					}
					onConfirm={() => asked && restore.mutate(asked)}
				/>
			</DialogContent>
		</Dialog>
	);
}
