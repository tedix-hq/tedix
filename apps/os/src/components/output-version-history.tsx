import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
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
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { OutputVersionName } from "@/components/output-version-name";
import {
	type RestoreRequest,
	VersionView,
} from "@/components/output-version-view";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { isConflictError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, normalizeD1Timestamp, relativeTime } from "@/lib/time";
import { germanCopy } from "@/shared/os-copy-de";

const OutputDocumentComparison = lazy(
	() => import("@/components/output-document-comparison"),
);

interface VersionRow {
	revision: number;
	note: string | null;
	versionName?: string;
	createdAt: string;
	createdById: string;
	createdByKind: "user" | "tedi" | "external_agent" | "service";
	author?: { name: string; self: boolean };
	throughAgent?: true;
	savedBy?: { name: string | null; email: string };
}

/** Who saved a version, in the words the list shows. */
export function versionSavedBy(version: VersionRow): string {
	if (version.savedBy)
		return `${version.savedBy.name ?? version.savedBy.email} (share link)`;
	const { author, throughAgent } = version;
	if (throughAgent)
		return `${author?.self === false ? author.name : author ? "You" : "A person"}, through the workspace agent`;
	if (author) return author.self ? "You" : author.name;
	if (version.createdByKind === "user") return "A person";
	if (version.createdByKind === "service") return "An automation";
	return "An agent";
}

function saverKey(version: VersionRow) {
	if (version.savedBy) return `share:${version.savedBy.email}`;
	if (version.createdByKind === "user" && version.createdById)
		return `user:${version.createdById}:${version.throughAgent ? "agent" : ""}`;
	return null;
}

function groupVersions<T extends VersionRow>(
	versions: T[],
	currentRevision: number | undefined,
) {
	const groups: T[][] = [];
	let previousSaver: string | null = null;
	let previousTime = NaN;
	for (const version of versions) {
		const saver =
			version.revision === currentRevision ||
			version.versionName ||
			version.note === "Uploaded workspace file"
				? null
				: saverKey(version);
		const time = Date.parse(normalizeD1Timestamp(version.createdAt));
		const gap = previousTime - time;
		if (saver && saver === previousSaver && gap >= 0 && gap <= 5 * 60_000)
			groups[groups.length - 1]!.push(version);
		else groups.push([version]);
		previousSaver = saver;
		previousTime = time;
	}
	return groups;
}

/**
 * Save a new version, either from the whole earlier body or from a single
 * change applied to the version the person compared it with.
 */
async function restoreVersion(
	outputId: string,
	{ revision, base, part }: RestoreRequest,
) {
	if (part)
		return osApi.osWorkspaces.outputs.patch({
			outputId,
			baseRevision: base.revision,
			patch: part.patch,
			...("label" in part && { restoreFromRevision: revision }),
			note:
				"label" in part
					? `${part.label.replace(/^Restore /, "Restored ")} from version ${revision}`
					: `Restored part of version ${revision}`,
		});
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
 * Every saved version of a file, newest first: who saved it, when, and its
 * note. A version can be read without changing anything, or restored.
 */
export function OutputVersionHistoryDialog({
	outputId,
	title,
	isSheet = false,
	canCompare = false,
	startComparing = false,
	onClose,
}: {
	outputId: string;
	title: string;
	isSheet?: boolean;
	canCompare?: boolean;
	startComparing?: boolean;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(true);
	const [comparing, setComparing] = useState(startComparing);
	const [viewing, setViewing] = useState<number | null>(null);
	const [namedOnly, setNamedOnly] = useState(false);
	// Keep the previewed revision fixed while confirming, even if queries refresh.
	const [asked, setAsked] = useState<RestoreRequest | null>(null);
	const [confirming, setConfirming] = useState(false);
	const allHistory = useInfiniteQuery(
		osQuery.osWorkspaces.outputs.history.infiniteOptions({
			input: (beforeRevision: number | undefined) => ({
				outputId,
				beforeRevision,
			}),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextBeforeRevision ?? undefined,
			staleTime: 0,
			refetchOnMount: "always",
		}),
	);
	const namedHistory = useInfiniteQuery(
		osQuery.osWorkspaces.outputs.history.infiniteOptions({
			input: (beforeRevision: number | undefined) => ({
				outputId,
				beforeRevision,
				namedOnly: true,
			}),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextBeforeRevision ?? undefined,
			staleTime: 0,
			refetchOnMount: "always",
			enabled: namedOnly,
		}),
	);
	const history = namedOnly ? namedHistory : allHistory;
	const versions = history.data?.pages.flatMap((page) => page.revisions) ?? [];
	const allVersions = namedOnly
		? (allHistory.data?.pages.flatMap((page) => page.revisions) ?? [])
		: versions;
	const currentRevision = allVersions[0];
	const versionGroups = groupVersions(versions, currentRevision?.revision);
	const canNameVersions = allHistory.data?.pages[0]?.canNameVersions;
	const viewedAt = allVersions.findIndex(
		(version) => version.revision === viewing,
	);
	const viewed =
		allVersions[viewedAt] ??
		versions.find((version) => version.revision === viewing);
	const openVersion = (revision: number) => {
		// The next older version says what this one changed.
		if (revision === allVersions.at(-1)?.revision && allHistory.hasNextPage)
			void allHistory.fetchNextPage();
		setViewing(revision);
	};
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
		onSuccess: async (_result, request) => {
			toast.success(
				request.part
					? `Restored one part of “${title}”`
					: `Restored a version of “${title}”`,
			);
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
			<DialogContent size={viewing !== null || comparing ? "xl" : "base"}>
				<DialogHeader>
					<DialogTitle className="wrap-anywhere">
						{comparing
							? "Compare documents"
							: viewing === null
								? "Version history"
								: (viewed?.versionName ?? `Version ${viewing}`)}
					</DialogTitle>
					<DialogDescription className="wrap-anywhere">
						{comparing
							? "Choose an original and a returned copy, or two saved versions. Both sources stay unchanged."
							: title}
						{!comparing && viewed?.versionName && ` · Version ${viewing}`}
					</DialogDescription>
				</DialogHeader>
				{isSheet && viewing === null && (
					<div className="grid gap-2">
						<Text as="p" role="body" tone="secondary">
							To bring back a deleted tab or rows, open the version just before
							the deletion.
						</Text>
						<Text as="p" role="body" tone="secondary">
							Every autosave is kept for at least 24 hours. After that, history
							may keep only one autosave per person per 10-minute period. Named
							versions are kept when autosaves are cleaned up.
						</Text>
					</div>
				)}
				{!comparing && canCompare && viewing === null && (
					<Button
						variant="outline"
						size="sm"
						className="justify-self-start"
						onClick={() => setComparing(true)}
					>
						Compare documents
					</Button>
				)}
				{!comparing && viewing === null && canNameVersions !== undefined && (
					<div className="flex flex-wrap gap-2">
						<Button
							variant="outline"
							size="sm"
							aria-pressed={!namedOnly}
							onClick={() => setNamedOnly(false)}
						>
							All versions
						</Button>
						<Button
							variant="outline"
							size="sm"
							aria-pressed={namedOnly}
							onClick={() => setNamedOnly(true)}
						>
							Named versions
						</Button>
					</div>
				)}
				{viewed && canNameVersions && (
					<OutputVersionName
						key={`name-${viewed.revision}`}
						outputId={outputId}
						revision={viewed.revision}
						name={viewed.versionName}
					/>
				)}
				{comparing ? (
					<Suspense fallback={<ListSkeleton rows={2} rowClassName="h-12" />}>
						<OutputDocumentComparison
							outputId={outputId}
							title={title}
							onBack={() => setComparing(false)}
						/>
					</Suspense>
				) : viewing !== null ? (
					<VersionView
						key={viewing}
						outputId={outputId}
						revision={viewing}
						isCurrent={viewing === currentRevision?.revision}
						note={viewed?.note}
						saved={
							viewed && {
								by: versionSavedBy(viewed),
								at: viewed.createdAt,
							}
						}
						older={
							viewedAt >= 0 ? allVersions[viewedAt + 1]?.revision : undefined
						}
						newer={allVersions[viewedAt - 1]?.revision}
						onView={openVersion}
						onBack={() => setViewing(null)}
						backLabel={namedOnly ? "Named versions" : undefined}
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
						{namedOnly
							? "There are no named versions yet."
							: "No versions yet. Saved changes will appear here."}
					</Text>
				) : (
					<>
						{currentRevision &&
							versions.some(
								(version) => version.revision < currentRevision.revision,
							) && (
								<Text as="p" role="body" tone="secondary">
									{germanCopy(
										"Open an older version to review it. If a comparison is available, it appears above the saved file. Viewing a version does not change the file.",
										"Öffne eine ältere Version, um sie zu prüfen. Wenn ein Vergleich verfügbar ist, erscheint er über der gespeicherten Datei. Beim Ansehen bleibt die Datei unverändert.",
									)}
								</Text>
							)}
						<ol
							className="m-0 list-none divide-y divide-kumo-hairline p-0"
							aria-label="Versions"
						>
							{versionGroups.map((group) => {
								const rows = group.map((version) => (
									<li
										key={version.revision}
										data-version={version.revision}
										className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2.5"
									>
										<div className="grid min-w-0 gap-0.5">
											<span className="flex flex-wrap items-center gap-2">
												<Text
													as="span"
													role="body"
													className="font-medium wrap-anywhere"
												>
													{version.versionName ?? `Version ${version.revision}`}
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
												{version.versionName &&
													`Version ${version.revision} · `}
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
												aria-label={
													version.versionName
														? `View ${version.versionName}`
														: `View version ${version.revision}`
												}
												onClick={() => openVersion(version.revision)}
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
								));
								if (group.length === 1) return rows[0];
								const newest = group[0]!;
								const oldest = group[group.length - 1]!;
								return (
									<li key={newest.revision}>
										<Collapsible>
											<CollapsibleDefaultTrigger className="w-full">
												{versionSavedBy(newest)} · {group.length} versions
												<Text
													as="span"
													role="label"
													tone="secondary"
													className="block"
												>
													{absoluteTime(oldest.createdAt)} –{" "}
													{absoluteTime(newest.createdAt)}
												</Text>
											</CollapsibleDefaultTrigger>
											<CollapsibleDefaultContent>
												<ol className="list-none divide-y divide-kumo-hairline ps-3">
													{rows}
												</ol>
											</CollapsibleDefaultContent>
										</Collapsible>
									</li>
								);
							})}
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
					title={
						asked?.part
							? `${"label" in asked.part ? asked.part.label : "Restore this part"} from version ${asked.revision}?`
							: `Restore version ${asked?.revision}?`
					}
					description={
						<span className="block wrap-anywhere">
							{asked?.part && "label" in asked.part
								? `This brings back the selected tab or rows and saves a new version of “${title}”. Newer edits and sharing stay in place.`
								: asked?.part
									? `This saves a new version of “${title}” with just the selected change.`
									: `This replaces all current content in “${title}” with the content from version ${asked?.revision} and saves a new version.`}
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
								? fileActionRefusal(
										restore.error,
										asked?.part ? "restore this part" : "restore this version",
									)
								: undefined
					}
					onConfirm={() => asked && restore.mutate(asked)}
				/>
			</DialogContent>
		</Dialog>
	);
}
