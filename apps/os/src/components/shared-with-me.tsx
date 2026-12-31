import { germanCopy } from "@/shared/os-copy-de";
import { AppWindow, Folder } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { OsShareReceived } from "@tedix/api-contract/schemas/os-share-links";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { fileTypeOfKind, type KindFilter } from "@/components/outputs-labels";
import { WorkspaceListRow } from "@/components/workspace-list-row";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { sharesReceivedQueryOptions } from "@/lib/query-options/workspaces";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

const FIRST_ROWS = 5;

export function sharedItemType(share: OsShareReceived) {
	return share.outputKind
		? fileTypeOfKind(share.outputKind)
		: share.resourceType === "folder"
			? { label: "Folder", icon: Folder }
			: { label: "App", icon: AppWindow };
}

/**
 * Files, folders and apps other people shared with this person by name. The rest of
 * the page lists what is in their workspaces, so a file that is already there
 * is not repeated here.
 */
export function useSharedWithMe(props: {
	kind: KindFilter;
	/** Lower-case words typed in the page's search field. */
	search: string;
	/** Ids of files and apps the page lists already. */
	listed: ReadonlySet<string>;
	/** False while the page shows a list these do not belong in. */
	shown: boolean;
}) {
	const received = useQuery({
		...sharesReceivedQueryOptions({ excludeArchivedWorkspaceFiles: true }),
		meta: LIVE_QUERY_META,
		enabled: props.shown,
	});
	const matchingItems = props.shown
		? (received.data?.items ?? []).filter(
				(share) =>
					!props.listed.has(share.resourceId) &&
					`${share.title} ${share.sharedByName ?? ""}`
						.toLocaleLowerCase()
						.includes(props.search),
			)
		: [];
	const items = matchingItems.filter(
		(share) =>
			props.kind === "all" ||
			props.kind ===
				(share.outputKind ?? (share.resourceType === "gadget" ? "app" : null)),
	);
	return { received, items, matchingItems };
}

export function SharedWithMe({
	received,
	items,
	all,
	onShowAll,
}: ReturnType<typeof useSharedWithMe> & {
	all: boolean;
	onShowAll: () => void;
}) {
	if (received.isLoadingError)
		return (
			<LoadError
				title={germanCopy(
					"Files shared with you could not be loaded",
					"Mit dir geteilte Dateien konnten nicht geladen werden",
				)}
				onRetry={() => void received.refetch()}
				retrying={received.isFetching}
			/>
		);
	if (items.length === 0) return null;
	return (
		<section className="grid gap-2" aria-label="Shared with you">
			<Text as="h2" role="section" className="m-0">
				Shared with you
			</Text>
			<Collection className="border-kumo-hairline">
				{items.slice(0, all ? undefined : FIRST_ROWS).map((share) => {
					const type = sharedItemType(share);
					return (
						<WorkspaceListRow key={share.id} className="relative">
							<IconFrame>
								<type.icon size={18} aria-hidden />
							</IconFrame>
							<span className="grid min-w-0 flex-1 gap-0.5">
								<span className="flex min-w-0 items-center gap-2">
									<Link
										href={share.path}
										data-file-open={
											share.resourceType === "output"
												? `share:${share.id}`
												: undefined
										}
										variant="record"
										className="inline-flex min-w-0 items-center wrap-anywhere type-tedix-body max-sm:min-h-0 coarse:min-h-0 after:absolute after:inset-0 after:content-['']"
									>
										{sanitizeUntrustedText(share.title)}
									</Link>
									{share.unread ? (
										<Badge variant="info">{germanCopy("New", "Neu")}</Badge>
									) : null}
								</span>
								<Text
									as="span"
									role="label"
									tone="secondary"
									className="wrap-anywhere"
								>
									{type.label} ·{" "}
									{share.sharedByName
										? `${sanitizeUntrustedText(share.sharedByName)} shared it`
										: germanCopy("Shared", "Geteilt")}{" "}
									<time
										dateTime={share.sharedAt}
										title={absoluteTime(share.sharedAt)}
									>
										{relativeTime(share.sharedAt)}
									</time>
								</Text>
							</span>
						</WorkspaceListRow>
					);
				})}
			</Collection>
			{items.length > FIRST_ROWS && !all ? (
				<Button
					className="justify-self-start"
					size="sm"
					variant="outline"
					onClick={onShowAll}
				>
					Show all {items.length}
				</Button>
			) : null}
		</section>
	);
}
